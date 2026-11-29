// Run inside the chat-service container with JWT_SECRET supplied by the runner.
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { AppDataSource, Conversation, ConversationMember, ConversationSummary, ConversationCall, Message, User } = require('/app/dist/chat-service/src/db');

const ids = [randomUUID(), randomUUID(), randomUUID()];
const conversationId = randomUUID();
const outsideId = randomUUID();
const sockets = [];
const rabbit = require('/app/dist/chat-service/src/rabbitmq');
async function eventually(check) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for background processing');
}
const token = (userId) => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: userId, exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
  const data = `${header}.${payload}`;
  return `${data}.${createHmac('sha256', process.env.JWT_SECRET).update(data).digest('base64url')}`;
};
async function request(userId, path, body, expected = 200) {
  const res = await fetch(`http://nginx/api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token(userId)}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  const payload = await res.json();
  assert.equal(res.status, expected, JSON.stringify(payload));
  return payload;
}
const callPath = `/conversations/${conversationId}/group-calls`;
async function stomp(userId, destination) {
  const ws = new WebSocket('ws://nginx/ws/websocket');
  sockets.push(ws);
  const frames = [];
  ws.addEventListener('message', (event) => frames.push(String(event.data)));
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.send(`CONNECT\naccept-version:1.2\nAuthorization:Bearer ${token(userId)}\n\n\0`);
  await eventually(() => frames.some((frame) => frame.startsWith('CONNECTED')));
  ws.send(`SUBSCRIBE\nid:regression\ndestination:${destination}\nreceipt:subscribed\n\n\0`);
  // Spring's simple broker does not emit STOMP subscription receipts.
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { ws, frames, send: (path, data) => ws.send(`SEND\ndestination:${path}\ncontent-type:application/json\n\n${JSON.stringify(data)}\0`) };
}
async function socket(userId, roomId) {
  const ws = new WebSocket(`ws://nginx/sfu/ws?${new URLSearchParams({ roomId, peerId: userId, token: token(userId) })}`);
  sockets.push(ws);
  const frames = [];
  ws.addEventListener('message', (event) => frames.push(JSON.parse(event.data)));
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Socket timeout')), 5000);
    ws.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('Socket failed')); }, { once: true });
  });
  return { ws, frames };
}

(async () => {
  // Never synchronize schema from a test process alongside the live service.
  AppDataSource.setOptions({ synchronize: false });
  await AppDataSource.initialize();
  const repo = (entity) => AppDataSource.getRepository(entity);
  try {
    await repo(User).save(ids.map((id, i) => ({ id, username: `regression-${id}`, email: `${id}@example.invalid`, displayName: `Regression ${i}` })));
    await repo(Conversation).save({ id: conversationId, type: 'GROUP', title: 'Isolated regression fixture', createdBy: ids[0] });
    await repo(ConversationMember).save(ids.map((userId, i) => ({ conversationId, userId, role: i ? 'MEMBER' : 'OWNER' })));
    await repo(ConversationSummary).save(ids.map((userId) => ({ conversationId, userId, conversationType: 'GROUP', unreadCount: 2 })));
    const base = Date.now() - 10000;
    const messages = [0, 1, 2].map((i) => ({ id: randomUUID(), conversationId, senderId: ids[0], contentType: 'TEXT', content: `fixture ${i}`, createdAt: new Date(base + i * 1234) }));
    await repo(Message).save(messages);
    // MariaDB creates timestamps with microseconds; JS Date only keeps milliseconds.
    await AppDataSource.query('UPDATE messages SET created_at = DATE_ADD(created_at, INTERVAL 549 MICROSECOND) WHERE id = ?', [messages[1].id]);
    const senderSocket = await stomp(ids[0], `/topic/conv.${conversationId}/read`);
    const readerSocket = await stomp(ids[1], '/user/queue/calls');
    const invitedSocket = await stomp(ids[2], '/user/queue/calls');
    await rabbit.connectRabbitMQ();
    const event = {
      messageId: messages[2].id, conversationId, senderId: ids[0], senderName: 'Regression',
      content: 'original', contentType: 'TEXT', createdAt: messages[2].createdAt.toISOString(),
      receiverIds: ids.slice(1), allMemberIds: ids, conversationType: 'GROUP',
    };
    await rabbit.publishNewMessage(event);
    await eventually(async () => (await repo(ConversationSummary).findOneBy({ conversationId, userId: ids[1] })).unreadCount === 3);
    const before = await request(ids[1], `/messages/${conversationId}`);
    assert.deepEqual(before.data.readReceipts, {});
    const result = await request(ids[1], `/conversations/${conversationId}/read`, { messageId: messages[1].id });
    assert.equal(result.unreadCount, 1, 'acknowledging visible messages must preserve a newer unread message');
    readerSocket.send('/app/message.read', { conversation_id: conversationId, message_id: messages[1].id, read_at: result.readAt });
    await eventually(() => senderSocket.frames.some((frame) => frame.startsWith('MESSAGE') && frame.includes(`"readAt":${result.readAt}`) && frame.includes(`"userId":"${ids[1]}"`)));
    await rabbit.publishNewMessage({ ...event, content: 'duplicate' });
    await rabbit.publishNewMessage({ ...event, content: 'duplicate' });
    await eventually(async () => (await repo(ConversationSummary).findOneBy({ conversationId, userId: ids[1] })).lastMessagePreview === 'duplicate');
    assert.equal((await repo(ConversationSummary).findOneBy({ conversationId, userId: ids[1] })).unreadCount, 1, 'redelivered events must not increment the unread count');
    await request(ids[1], `/conversations/${conversationId}/read`, { messageId: messages[0].id });
    const member = await repo(ConversationMember).findOneBy({ conversationId, userId: ids[1] });
    assert.equal(member.lastReadAt.getTime(), messages[1].createdAt.getTime(), 'an older response must not rewind the read cursor');
    const preciseCursor = async () => Number((await AppDataSource.query(
      'SELECT reader.last_read_at = target.created_at AS precise FROM conversation_members reader INNER JOIN messages target ON target.id = ? WHERE reader.conversation_id = ? AND reader.user_id = ?',
      [messages[1].id, conversationId, ids[1]],
    ))[0].precise);
    assert.equal(await preciseCursor(), 1, 'read cursor must retain the message microseconds');
    // Also verify correction of cursors written by the previous implementation.
    await repo(ConversationMember).update({ conversationId, userId: ids[1] }, { lastReadAt: messages[1].createdAt });
    const repair = spawnSync(process.execPath, ['/app/dist/chat-service/src/scripts/repair-read-cursors.js', '--apply', `--conversation=${conversationId}`], { encoding: 'utf8', timeout: 15000 });
    assert.equal(repair.status, 0, repair.stderr || repair.stdout);
    assert.equal(await preciseCursor(), 1);
    assert.equal((await repo(ConversationSummary).findOneBy({ conversationId, userId: ids[1] })).unreadCount, 1);
    const after = await request(ids[0], `/messages/${conversationId}`);
    assert.equal(after.data.readReceipts[ids[1]], messages[1].createdAt.getTime());
    assert.equal(after.data.readReceipts[ids[2]], undefined, 'an unopened conversation must not become read');
    const list = await request(ids[1], '/conversations?limit=100');
    assert.equal(list.data.find((c) => c.id === conversationId).unreadCount, 1);
    await request(ids[1], `/conversations/${conversationId}/read`, { messageId: randomUUID() }, 400);
    console.log('PASS: bounded, persistent read receipts and unread counts');

    const [created, concurrent] = await Promise.all([
      request(ids[0], callPath, { type: 'AUDIO' }), request(ids[1], callPath, { type: 'VIDEO' }),
    ]);
    const session = created.session;
    assert.equal(session.status, 'ACTIVE', 'the ongoing-call banner expects an ACTIVE session');
    assert.ok(created.participants.some((p) => !p.leftAt));
    await eventually(() => invitedSocket.frames.some((frame) => frame.includes('"type":"incoming_group_call"') && frame.includes(`"session_id":"${session.id}"`) && frame.includes(`"sfu_room_id":"${session.id}"`)));
    assert.equal(concurrent.session.id, session.id, 'simultaneous callers must share one session');
    const room = await request(ids[0], '/sfu/rooms', { roomId: session.sfuRoomId, conversationId });
    assert.ok(room.routerRtpCapabilities.codecs.length);
    await request(outsideId, `/sfu/rooms/${session.sfuRoomId}`, undefined, 403);
    const first = await socket(ids[0], session.sfuRoomId);
    const second = await socket(ids[1], session.sfuRoomId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(second.frames.some((m) => m.type === 'room-joined' && m.peers.includes(ids[0])));
    assert.ok(first.frames.some((m) => m.type === 'peer-joined' && m.peerId === ids[1]));
    const transport = await request(ids[0], `/sfu/rooms/${session.id}/create-transport`, { direction: 'send', peerId: ids[0] });
    assert.ok(transport.iceCandidates.some((c) => c.protocol === 'udp'));
    assert.ok(transport.iceCandidates.some((c) => c.protocol === 'tcp'));
    await request(ids[1], `/sfu/rooms/${session.id}/connect-transport`, { transportId: transport.transportId, dtlsParameters: {} }, 404);
    const recvTransport = await request(ids[1], `/sfu/rooms/${session.id}/create-transport`, { direction: 'recv' });
    const codec = room.routerRtpCapabilities.codecs.find((c) => c.mimeType.toLowerCase() === 'audio/opus');
    const producer = await request(ids[0], `/sfu/rooms/${session.id}/produce`, {
      transportId: transport.transportId, kind: 'audio', rtpParameters: {
        codecs: [{ mimeType: codec.mimeType, payloadType: codec.preferredPayloadType, clockRate: codec.clockRate,
          channels: codec.channels, parameters: codec.parameters, rtcpFeedback: codec.rtcpFeedback }],
        encodings: [{ ssrc: 10101010 }], rtcp: { cname: 'regression-fixture' },
      },
    });
    const consumer = await request(ids[1], `/sfu/rooms/${session.id}/consume`, {
      transportId: recvTransport.transportId, producerId: producer.producerId, rtpCapabilities: room.routerRtpCapabilities,
    });
    assert.equal(consumer.kind, 'audio');
    await request(ids[1], `/sfu/rooms/${session.id}/resume-consumer`, { consumerId: consumer.consumerId });
    await eventually(() => second.frames.some((m) => m.type === 'new-consumer' && m.producerId === producer.producerId));
    await request(ids[0], `/sfu/rooms/${session.id}/close-producer`, { producerId: producer.producerId });
    await eventually(() => second.frames.some((m) => m.type === 'producer-closed' && m.producerId === producer.producerId));
    await request(ids[1], `${callPath}/${session.id}/leave`, {});
    second.ws.close();
    assert.equal((await request(ids[0], `${callPath}/active`)).session.id, session.id, 'leaving must not end the other participant call');
    await request(ids[0], `${callPath}/${session.id}/leave`, {});
    first.ws.close();
    assert.equal(await request(ids[0], `${callPath}/active`), null, 'the last participant leaving must end the session');
    await request(ids[2], `${callPath}/${session.id}/join`, {}, 400);
    const nextCall = await request(ids[0], callPath, { type: 'VIDEO' });
    await request(ids[2], `${callPath}/${nextCall.session.id}/join`, {});
    await request(ids[2], `${callPath}/${nextCall.session.id}/end`, {}, 400);
    await request(ids[0], `${callPath}/${nextCall.session.id}/end`, {});
    assert.equal(await request(ids[0], `${callPath}/active`), null);
    console.log('PASS: group session concurrency, SFU routing, sockets, access control and leave lifecycle');
  } finally {
    for (const ws of sockets) ws.close();
    for (const entity of [Message, ConversationCall, ConversationSummary, ConversationMember]) await repo(entity).delete({ conversationId });
    await repo(Conversation).delete(conversationId);
    for (const id of ids) await repo(User).delete(id);
    await AppDataSource.destroy();
    await rabbit.closeRabbitMQ();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
