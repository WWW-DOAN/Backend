// Run inside auth-service; fixtures are isolated and removed in finally.
const assert = require('node:assert/strict');
const { randomUUID, createHmac } = require('node:crypto');
const { In } = require('typeorm');
const { AppDataSource, User, FriendRequest, Friendship } = require('/app/dist/db');

const base = process.env.TEST_PUBLIC_BACKEND_URL || 'http://nginx';
const origin = 'https://frontend-web-dktl.vercel.app';
const ids = [randomUUID(), randomUUID(), randomUUID()];
const sockets = [];
const token = (id) => {
  const data = [
    { alg: 'HS256', typ: 'JWT' },
    { sub: id, exp: Math.floor(Date.now() / 1000) + 300 },
  ].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  return `${data}.${createHmac('sha256', process.env.JWT_SECRET).update(data).digest('base64url')}`;
};

async function request(id, path, body, method = body === undefined ? 'GET' : 'POST', expected = 200) {
  const response = await fetch(`${base}/api/friends${path}`, {
    method,
    headers: { Authorization: `Bearer ${token(id)}`, 'Content-Type': 'application/json', Origin: origin, 'ngrok-skip-browser-warning': 'true' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json();
  assert.equal(response.status, expected, JSON.stringify(payload));
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  return payload.data;
}

async function eventually(check) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for friendship notification');
}

async function subscribe(id) {
  const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/ws/websocket`);
  sockets.push(ws);
  const frames = [];
  const events = [];
  ws.addEventListener('message', ({ data }) => {
    const frame = String(data);
    frames.push(frame);
    if (frame.startsWith('MESSAGE')) events.push(JSON.parse(frame.slice(frame.indexOf('\n\n') + 2).replace(/\0$/, '')));
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('WebSocket connection timed out')), 10000);
    ws.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('WebSocket connection failed')); }, { once: true });
  });
  ws.send(`CONNECT\naccept-version:1.2\nAuthorization:Bearer ${token(id)}\n\n\0`);
  await eventually(() => frames.some((frame) => frame.startsWith('CONNECTED')));
  ws.send('SUBSCRIBE\nid:friend-regression\ndestination:/user/queue/friends\n\n\0');
  await new Promise((resolve) => setTimeout(resolve, 200));
  return events;
}

(async () => {
  AppDataSource.setOptions({ synchronize: false });
  await AppDataSource.initialize();
  const users = AppDataSource.getRepository(User);
  try {
    await users.save(ids.map((id, i) => ({
      id, username: `friend-test-${id}`, email: `${id}@example.invalid`,
      displayName: `Friend test ${i}`, passwordHash: 'isolated-test-fixture',
    })));
    const [senderEvents, receiverEvents, outsiderEvents] = await Promise.all(ids.map(subscribe));
    assert.deepEqual(await request(ids[1], '/requests/pending'), []);

    const created = await request(ids[0], '/requests', { receiverId: ids[1], message: 'Isolated notification test' }, 'POST', 201);
    await eventually(() => receiverEvents.some((event) => event.type === 'friend_request_created' && event.request_id === created.id));
    await eventually(() => senderEvents.some((event) => event.type === 'friend_request_created' && event.request_id === created.id));
    const pending = await request(ids[1], '/requests/pending');
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sender.id, ids[0]);
    assert.equal(pending[0].sender.displayName, 'Friend test 0');
    console.log('PASS: Request delivery, recipient metadata and pending badge count');

    await request(ids[0], `/requests/${created.id}`, undefined, 'DELETE');
    await eventually(() => receiverEvents.some((event) => event.type === 'friend_request_cancelled' && event.request_id === created.id));
    assert.equal((await request(ids[1], '/requests/pending')).length, 0);
    console.log('PASS: Cancellation notifies recipient and clears pending count');

    const accepted = await request(ids[0], '/requests', { receiverId: ids[1] }, 'POST', 201);
    await request(ids[1], `/requests/${accepted.id}`, { action: 'accepted' }, 'PUT');
    await eventually(() => senderEvents.some((event) => event.type === 'friend_request_accepted' && event.request_id === accepted.id));
    assert.equal((await request(ids[1], '/requests/pending')).length, 0);
    assert.equal((await request(ids[0], '/requests/sent')).length, 0);
    assert.equal((await request(ids[0], '')).some((friend) => friend.id === ids[1]), true);
    assert.equal((await request(ids[1], '')).some((friend) => friend.id === ids[0]), true);
    console.log('PASS: Acceptance updates both users and clears pending/sent counts');

    await request(ids[0], `/${ids[1]}`, undefined, 'DELETE');
    await eventually(() => receiverEvents.some((event) => event.type === 'friend_removed'));
    assert.equal((await request(ids[1], '')).length, 0);

    const rejected = await request(ids[0], '/requests', { receiverId: ids[1] }, 'POST', 201);
    await request(ids[1], `/requests/${rejected.id}`, { action: 'rejected' }, 'PUT');
    await eventually(() => senderEvents.some((event) => event.type === 'friend_request_rejected' && event.request_id === rejected.id));
    assert.equal((await request(ids[1], '/requests/pending')).length, 0);
    assert.equal(outsiderEvents.length, 0);
    console.log('PASS: Rejection updates recipient; unrelated users receive no events');
    console.log(`PASS: Friendship notification suite via ${base}`);
  } finally {
    sockets.forEach((ws) => ws.close());
    await AppDataSource.getRepository(FriendRequest).delete([{ senderId: In(ids) }, { receiverId: In(ids) }]);
    await AppDataSource.getRepository(Friendship).delete([{ userId: In(ids) }, { friendId: In(ids) }]);
    await users.delete({ id: In(ids) });
    await AppDataSource.destroy();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
