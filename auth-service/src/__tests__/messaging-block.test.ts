import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import express from 'express';
import { AppDataSource, Block } from '../db';
import friendRouter from '../friend/friend.router';
import * as friends from '../friend/friend.service';

const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';

test('messaging block lookup respects either direction and reflects unblocking immediately', async t => {
  const blocks: Array<{ blockerId: string; blockedId: string }> = [];
  t.mock.method(AppDataSource, 'getRepository', ((entity: unknown) => {
    assert.equal(entity, Block);
    return { findOne: async ({ where }: { where: typeof blocks }) =>
      blocks.find(block => where.some(pair => pair.blockerId === block.blockerId && pair.blockedId === block.blockedId)) || null };
  }) as any);
  assert.equal(await friends.isMessagingBlocked(a, b), false);
  blocks.push({ blockerId: a, blockedId: b });
  assert.equal(await friends.isMessagingBlocked(a, b), true);
  assert.equal(await friends.isMessagingBlocked(b, a), true);
  assert.equal(await friends.isMessagingBlocked(a, 'unrelated'), false);
  blocks.push({ blockerId: b, blockedId: a });
  blocks.shift();
  assert.equal(await friends.isMessagingBlocked(a, b), true);
  blocks.length = 0;
  assert.equal(await friends.isMessagingBlocked(a, b), false);
});

test('internal block lookup requires the internal key, validates IDs and reports lookup failures', async t => {
  const previousKey = process.env.INTERNAL_API_KEY;
  process.env.INTERNAL_API_KEY = 'messaging-block-test-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = previousKey;
  });
  let fail = false;
  const lookup = t.mock.method(friends, 'isMessagingBlocked', async (userId: string, targetId: string) => {
    assert.equal(userId, a);
    assert.equal(targetId, b);
    if (fail) throw new Error('DB unavailable');
    return true;
  });
  const app = express();
  app.use('/friends', friendRouter);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}/friends/internal/block-status?userId=${a}&targetId=${b}`;
  for (const key of ['', 'wrong-key']) {
    assert.equal((await fetch(url, { headers: { 'x-internal-api-key': key } })).status, 401);
  }
  assert.equal(lookup.mock.callCount(), 0);
  const headers = { 'x-internal-api-key': process.env.INTERNAL_API_KEY };
  assert.equal((await fetch(url.replace(a, 'invalid'), { headers })).status, 400);
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { blocked: true });
  fail = true;
  assert.equal((await fetch(url, { headers })).status, 503);
  delete process.env.INTERNAL_API_KEY;
  assert.equal((await fetch(url, { headers })).status, 401);
});
