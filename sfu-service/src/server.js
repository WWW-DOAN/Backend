import express from 'express';
import { createServer } from 'node:http';
import jwt from 'jsonwebtoken';
import { timingSafeEqual } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { createWorker } from 'mediasoup';
import { isSessionActive } from './session-client.js';

const chatUrl = process.env.CHAT_SERVICE_URL || 'http://localhost:3003';
const internalKey = process.env.INTERNAL_API_KEY;
const jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret || !internalKey) throw new Error('JWT_SECRET and INTERNAL_API_KEY are required');
const worker = await createWorker({ logLevel: 'warn' });
worker.on('died', () => process.exit(1));
function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

const rooms = new Map();
const pendingRooms = new Map();
const app = express();
app.use(express.json({ limit: '1mb' }));
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

async function authenticate(token) {
  const payload = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('Invalid user');
  if (!payload.sid || !await isSessionActive(token)) throw new Error('Session revoked');
  return payload.sub;
}

async function chatRequest(path, options = {}) {
  const res = await fetch(`${chatUrl}/internal/group-calls/${path}`, {
    ...options, headers: { 'x-internal-api-key': internalKey, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw Object.assign(new Error('Call is not active or access denied'), { status: res.status });
  return res.json();
}

const access = (roomId, userId) => chatRequest(`${encodeURIComponent(roomId)}/access?userId=${encodeURIComponent(userId)}`);

function broadcast(room, message, exclude) {
  const data = JSON.stringify(message);
  for (const [peerId, ws] of room.peers) if (peerId !== exclude && ws.readyState === WebSocket.OPEN) ws.send(data);
}

function closeRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  rooms.delete(roomId);
  clearTimeout(room.idleTimer);
  room.router.close();
  for (const ws of room.peers.values()) ws.close(1000, 'Room closed');
}

function scheduleIdleClose(roomId, room) {
  clearTimeout(room.idleTimer);
  room.idleTimer = setTimeout(() => { if (!room.peers.size) closeRoom(roomId); }, 30000);
  room.idleTimer.unref();
}

async function getOrCreateRoom(roomId, conversationId) {
  if (rooms.has(roomId)) return rooms.get(roomId);
  if (pendingRooms.has(roomId)) return pendingRooms.get(roomId);
  const pending = (async () => {
    const router = await worker.createRouter({ mediaCodecs: [
      { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
      { kind: 'video', mimeType: 'video/VP8', clockRate: 90000, parameters: { 'x-google-start-bitrate': 1000 } },
    ] });
    const room = { router, conversationId, peers: new Map(), transports: new Map(), producers: new Map(), consumers: new Map(), mediaStates: new Map() };
    rooms.set(roomId, room);
    scheduleIdleClose(roomId, room);
    return room;
  })();
  pendingRooms.set(roomId, pending);
  try { return await pending; } finally { pendingRooms.delete(roomId); }
}

function roomData(roomId, room) {
  return { roomId, conversationId: room.conversationId, routerRtpCapabilities: room.router.rtpCapabilities };
}

function owned(map, id, userId) {
  const item = map.get(id);
  if (!item || item.appData.peerId !== userId) throw Object.assign(new Error('Resource not found'), { status: 404 });
  return item;
}

const route = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (error) { console.warn(error.message); res.status(error.status || 400).json({ message: error.message }); }
};

app.get(['/health', '/ready'], (_req, res) => res.status(worker.closed ? 503 : 200).json({ status: worker.closed ? 'unavailable' : 'ok' }));
app.get('/internal/rooms/:roomId', (req, res) => {
  if (!safeEqual(req.headers['x-internal-api-key'], internalKey)) { res.sendStatus(401); return; }
  const room = rooms.get(req.params.roomId);
  res.json({ peerIds: room ? [...room.peers.keys()] : [] });
});
app.post('/internal/rooms/:roomId/close', (req, res) => {
  if (!safeEqual(req.headers['x-internal-api-key'], internalKey)) { res.sendStatus(401); return; }
  closeRoom(req.params.roomId);
  res.json({ success: true });
});
app.use('/api', async (req, res, next) => {
  try { req.userId = await authenticate((req.headers.authorization || '').replace(/^Bearer /i, '')); next(); }
  catch { res.status(401).json({ message: 'Unauthorized' }); }
});
app.post('/api/rooms', route(async (req, res) => {
  const { roomId, conversationId } = req.body;
  if (typeof roomId !== 'string' || typeof conversationId !== 'string') throw new Error('roomId and conversationId are required');
  const permission = await access(roomId, req.userId);
  if (permission.conversationId !== conversationId) throw new Error('Invalid conversation');
  res.json(roomData(roomId, await getOrCreateRoom(roomId, conversationId)));
}));
app.use('/api/rooms/:roomId', async (req, res, next) => {
  try {
    await access(req.params.roomId, req.userId);
    req.room = rooms.get(req.params.roomId);
    if (!req.room) { res.status(404).json({ message: 'Room not found' }); return; }
    next();
  } catch (error) { res.status(error.status || 400).json({ message: error.message }); }
});
app.get('/api/rooms/:roomId', route(async (req, res) => res.json(roomData(req.params.roomId, req.room))));
app.get('/api/rooms/:roomId/producers', route(async (req, res) => res.json({ producers:
  [...req.room.producers.values()].map((p) => ({ id: p.id, kind: p.kind, peerId: p.appData.peerId }))
})));
app.post('/api/rooms/:roomId/create-transport', route(async (req, res) => {
  if (!['send', 'recv'].includes(req.body.direction)) throw new Error('Invalid transport direction');
  const portRange = { min: Number(process.env.SFU_MEDIA_PORT_MIN) || 40000, max: Number(process.env.SFU_MEDIA_PORT_MAX) || 40099 };
  const ip = process.env.SFU_LISTEN_IP || '0.0.0.0';
  const announcedAddress = process.env.SFU_ANNOUNCED_IP || '127.0.0.1';
  const transport = await req.room.router.createWebRtcTransport({
    listenInfos: ['udp', 'tcp'].map((protocol) => ({ protocol, ip, announcedAddress, portRange })),
    enableUdp: true, enableTcp: true, preferUdp: true,
    appData: { peerId: req.userId, direction: req.body.direction },
  });
  req.room.transports.set(transport.id, transport);
  transport.observer.on('close', () => req.room.transports.delete(transport.id));
  transport.on('dtlsstatechange', (state) => { if (state === 'closed' || state === 'failed') transport.close(); });
  res.json({ transportId: transport.id, iceParameters: transport.iceParameters, iceCandidates: transport.iceCandidates, dtlsParameters: transport.dtlsParameters });
}));
app.post('/api/rooms/:roomId/connect-transport', route(async (req, res) => {
  await owned(req.room.transports, req.body.transportId, req.userId).connect({ dtlsParameters: req.body.dtlsParameters });
  res.json({ success: true });
}));
app.post('/api/rooms/:roomId/produce', route(async (req, res) => {
  const transport = owned(req.room.transports, req.body.transportId, req.userId);
  if (transport.appData.direction !== 'send' || !['audio', 'video'].includes(req.body.kind)) throw new Error('Invalid producer');
  const producer = await transport.produce({ kind: req.body.kind, rtpParameters: req.body.rtpParameters, appData: { peerId: req.userId } });
  req.room.producers.set(producer.id, producer);
  producer.observer.on('close', () => {
    req.room.producers.delete(producer.id);
    broadcast(req.room, { type: 'producer-closed', producerId: producer.id, peerId: req.userId, kind: producer.kind });
  });
  broadcast(req.room, { type: 'new-consumer', producerId: producer.id, peerId: req.userId, kind: producer.kind }, req.userId);
  res.json({ producerId: producer.id });
}));
app.post('/api/rooms/:roomId/consume', route(async (req, res) => {
  const transport = owned(req.room.transports, req.body.transportId, req.userId);
  const producer = req.room.producers.get(req.body.producerId);
  if (transport.appData.direction !== 'recv' || !producer || producer.appData.peerId === req.userId) throw new Error('Invalid consumer');
  if (!req.room.router.canConsume({ producerId: producer.id, rtpCapabilities: req.body.rtpCapabilities })) throw new Error('Unsupported capabilities');
  const consumer = await transport.consume({ producerId: producer.id, rtpCapabilities: req.body.rtpCapabilities, paused: true, appData: { peerId: req.userId } });
  req.room.consumers.set(consumer.id, consumer);
  const close = () => { req.room.consumers.delete(consumer.id); consumer.close(); };
  consumer.on('transportclose', close);
  consumer.on('producerclose', close);
  consumer.observer.on('close', () => req.room.consumers.delete(consumer.id));
  res.json({ consumerId: consumer.id, producerId: producer.id, kind: consumer.kind, rtpParameters: consumer.rtpParameters, type: consumer.type });
}));
app.post('/api/rooms/:roomId/resume-consumer', route(async (req, res) => {
  await owned(req.room.consumers, req.body.consumerId, req.userId).resume();
  res.json({ success: true });
}));
app.post('/api/rooms/:roomId/close-producer', route(async (req, res) => {
  owned(req.room.producers, req.body.producerId, req.userId).close();
  res.json({ success: true });
}));

server.on('upgrade', async (req, socket, head) => {
  try {
    const url = new URL(req.url, 'http://sfu');
    if (url.pathname !== '/ws') throw new Error('Unknown endpoint');
    const token = url.searchParams.get('token');
    const userId = await authenticate(token);
    const roomId = url.searchParams.get('roomId');
    await access(roomId, userId);
    const room = rooms.get(roomId);
    if (!room) throw new Error('Room not found');
    wss.handleUpgrade(req, socket, head, (ws) => {
      clearTimeout(room.idleTimer);
      const old = room.peers.get(userId);
      room.peers.set(userId, ws);
      old?.close(1000, 'Reconnected');
      ws.alive = true;
      ws.token = token;
      ws.on('pong', () => { ws.alive = true; });
      ws.send(JSON.stringify({ type: 'room-joined', peers: [...room.peers.keys()].filter((id) => id !== userId) }));
      for (const [peerId, state] of room.mediaStates) ws.send(JSON.stringify({ type: 'peer-media-state', peerId, ...state }));
      broadcast(room, { type: 'peer-joined', peerId: userId }, userId);
      ws.on('message', async (raw) => {
        try {
          const message = JSON.parse(raw.toString());
          if (message.type === 'auth') {
            if (await authenticate(message.token) !== userId) { ws.close(1008, 'Invalid user'); return; }
            ws.token = message.token;
            return;
          }
          if (!await isSessionActive(ws.token)) { ws.close(1008, 'Session revoked or expired'); return; }
          if (message.type === 'media-state') {
            const state = { audioMuted: !!message.audioMuted, videoMuted: !!message.videoMuted };
            room.mediaStates.set(userId, state);
            broadcast(room, { type: 'peer-media-state', peerId: userId, ...state }, userId);
          }
        } catch { /* Ignore malformed signaling frames. */ }
      });
      ws.on('error', (error) => console.warn('SFU socket:', error.message));
      ws.on('close', () => {
        if (room.peers.get(userId) !== ws) return;
        room.peers.delete(userId);
        room.mediaStates.delete(userId);
        for (const transport of room.transports.values()) if (transport.appData.peerId === userId) transport.close();
        broadcast(room, { type: 'peer-left', peerId: userId });
        chatRequest(`${roomId}/leave`, { method: 'POST', body: JSON.stringify({ userId }) }).catch((error) => console.warn('Leave call:', error.message));
        if (!room.peers.size) scheduleIdleClose(roomId, room);
      });
    });
  } catch {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  }
});

const heartbeat = setInterval(() => {
  for (const room of rooms.values()) for (const ws of room.peers.values()) {
    if (!ws.alive) ws.terminate();
    else { ws.alive = false; ws.ping(); }
    if (!ws.checkingSession) {
      ws.checkingSession = true;
      const checkedToken = ws.token;
      void isSessionActive(checkedToken).then(active => {
        if (!active && ws.token === checkedToken) ws.close(1008, 'Session revoked or expired');
      }).finally(() => { ws.checkingSession = false; });
    }
  }
}, 15000);
heartbeat.unref();

function shutdown() {
  clearInterval(heartbeat);
  for (const id of rooms.keys()) closeRoom(id);
  wss.close();
  server.close();
  worker.close();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
server.listen(Number(process.env.SFU_PORT) || 4000, '0.0.0.0', () => console.log('SFU service listening'));
