import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDataSource, Conversation, ConversationMember, ConversationSettings, Message, MessageForward } from '../db';
import { sendMessage } from '../chat/chat.service';
import { forwardMessage } from '../messages/commands/forward-message.command';
import * as auth from '../auth-client';
import * as rabbit from '../rabbitmq';
import * as redis from '../redis';

function harness(t: TestContext) {
  let blocked = false;
  let unavailable = false;
  let member = true;
  const writes: any[] = [];
  const forwards: any[] = [];
  const conversations = [
    { id: 'direct', type: 'DIRECT' }, { id: 'group', type: 'GROUP' }, { id: 'self', type: 'DIRECT' },
  ];
  const source = { id: 'source', conversationId: 'group', content: 'Forward me', contentType: 'TEXT' };
  const repositories = new Map<unknown, unknown>([
    [Conversation, { findOneBy: async ({ id }: { id: string }) => conversations.find(c => c.id === id) }],
    [ConversationMember, {
      findOneBy: async () => member ? { role: 'MEMBER' } : null,
      find: async ({ where }: any) => (where.conversationId === 'self' ? ['a'] : ['a', 'b']).map(userId => ({ userId })),
    }],
    [ConversationSettings, { findOneBy: async () => null }],
    [Message, {
      findOneBy: async () => source,
      create: (value: any) => ({ ...value, createdAt: new Date() }),
      save: async (value: any) => { writes.push(...(Array.isArray(value) ? value : [value])); return value; },
    }],
    [MessageForward, {
      findOneBy: async () => null,
      create: (value: any) => value,
      save: async (value: any) => { forwards.push(value); return value; },
    }],
  ]);
  t.mock.method(AppDataSource, 'getRepository', ((entity: unknown) => {
    assert.ok(repositories.has(entity), 'unexpected repository');
    return repositories.get(entity);
  }) as any);
  const lookup = t.mock.method(auth, 'isMessagingBlocked', async () => {
    if (unavailable) throw new Error('Auth unavailable');
    return blocked;
  });
  const publish = t.mock.method(rabbit, 'publishNewMessage', () => {});
  const redisLookup = t.mock.method(redis, 'getRedisClient', () => null);
  return { writes, forwards, lookup, publish, redisLookup,
    block: () => { blocked = true; }, unblock: () => { blocked = false; },
    failLookup: () => { unavailable = true; }, denyMembership: () => { member = false; } };
}

test('a block prevents both users from sending text, replies, attachments and retries before any write or publish', async t => {
  const h = harness(t);
  h.block();
  for (const sender of ['a', 'b']) {
    for (const attachments of [[], [{ type: 'image' }], [{ type: 'document' }], [{ type: 'audio' }], [{ type: 'contact' }]]) {
      await assert.rejects(sendMessage(sender, 'direct', 'hello', 'TEXT', attachments, 'reply', 'retry-id'),
        { code: 'USER_BLOCKED', statusCode: 403 });
    }
  }
  assert.deepEqual(h.writes, []);
  assert.equal(h.publish.mock.callCount(), 0);
  assert.equal(h.redisLookup.mock.callCount(), 0, 'authorization must run before idempotency');
  assert.deepEqual(h.lookup.mock.calls[0].arguments, ['a', 'b']);
  assert.deepEqual(h.lookup.mock.calls[5].arguments, ['b', 'a']);
});

test('unblocking permits the next send immediately and preserves message history', async t => {
  const h = harness(t);
  await sendMessage('a', 'direct', 'before');
  h.block();
  await assert.rejects(sendMessage('b', 'direct', 'blocked'), { code: 'USER_BLOCKED' });
  h.unblock();
  await sendMessage('b', 'direct', 'after');
  assert.deepEqual(h.writes.map(m => m.content), ['before', 'after']);
  assert.equal(h.publish.mock.callCount(), 2);
});

test('lookup failures stop direct sends but do not affect groups or self conversations', async t => {
  const h = harness(t);
  h.failLookup();
  await assert.rejects(sendMessage('a', 'direct', 'hello'), { code: 'BLOCK_STATUS_UNAVAILABLE', statusCode: 503 });
  assert.deepEqual(h.writes, []);
  await sendMessage('a', 'group', 'group hello');
  await sendMessage('a', 'self', 'saved message');
  assert.equal(h.lookup.mock.callCount(), 1);
  assert.equal(h.writes.length, 2);
});

test('non-members are rejected before checking block state', async t => {
  const h = harness(t);
  h.denyMembership();
  await assert.rejects(sendMessage('outsider', 'direct', 'hello'), /not a member/);
  assert.equal(h.lookup.mock.callCount(), 0);
  assert.deepEqual(h.writes, []);
});

test('forwarding cannot bypass blocks, including batches containing an allowed group', async t => {
  const h = harness(t);
  h.block();
  const targets = [{ message_id: 'allowed', conversation_id: 'group' }, { message_id: 'blocked', conversation_id: 'direct' }];
  for (const sender of ['a', 'b']) {
    await assert.rejects(forwardMessage(sender, 'forward-id', 'source', targets), { code: 'USER_BLOCKED' });
  }
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.forwards, []);
  h.unblock();
  await forwardMessage('a', 'forward-id', 'source', targets);
  assert.equal(h.writes.length, 2);
  assert.equal(h.forwards.length, 1);
});
