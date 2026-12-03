import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { ConversationCall, Message } from '../db';

function harness() {
  let now = Date.now();
  let sequence = 0;
  const calls = new Map<string, ConversationCall>();
  const messages: Message[] = [];
  const summaries = new Map<string, { unreadCount: number }>();
  const notifications: { eventType?: string }[] = [];
  const messageEvents: { metadata?: Record<string, unknown> }[] = [];
  const blocks = new Set<string>();
  let lookupUnavailable = false;
  const members = ['A', 'B'].map((userId) => ({ userId, conversationId: 'direct', lastReadAt: new Date(now - 1000) }));
  class Clock extends Date {
    constructor(value?: string | number | Date) { super(value === undefined ? now : new Date(value).getTime()); }
    static now() { return now; }
  }
  const findCall = async (where: Record<string, unknown>) => {
    const call = [...calls.values()].find((c) => Object.entries(where).every(([k, v]) => c[k as keyof ConversationCall] === v));
    return call ? structuredClone(call) : null;
  };
  const callRepo = {
    findOneBy: findCall, findOne: ({ where }: { where: Record<string, unknown> }) => findCall(where),
    create: (c: ConversationCall) => c,
    save: async (c: ConversationCall) => { calls.set(c.id, structuredClone(c)); return c; },
    createQueryBuilder: () => {
      const query = {
        innerJoin: () => query, where: () => query, andWhere: () => query,
        getMany: async () => [...calls.values()].filter((c) => c.status === 'ONGOING').map((c) => structuredClone(c)),
      };
      return query;
    },
  };
  const messageRepo = {
    create: (m: Message) => m,
    save: async (m: Message) => { messages.push(structuredClone(m)); return m; },
    createQueryBuilder: () => {
      let reader = '';
      const query = {
        innerJoin: (_entity: unknown, _alias: string, _clause: string, params: { userId: string }) => { reader = params.userId; return query; },
        where: () => query, andWhere: () => query,
        getCount: async () => messages.filter((m) => m.senderId !== reader && m.contentType !== 'SYSTEM'
          && m.createdAt > members.find((member) => member.userId === reader)!.lastReadAt).length,
      };
      return query;
    },
  };
  const repos: Record<string, unknown> = {
    call: callRepo, message: messageRepo,
    conversation: { findOneBy: async () => ({ id: 'direct', type: 'DIRECT' }), findOneOrFail: async () => ({ id: 'direct' }), update: async () => {} },
    member: { find: async () => members, findBy: async () => members, findOneOrFail: async () => members[0] },
    summary: { upsert: async (row: { userId: string; unreadCount: number }) => summaries.set(row.userId, row) },
  };
  const manager = { getRepository: (entity: string) => repos[entity] };
  let tail = Promise.resolve();
  const AppDataSource = {
    ...manager,
    transaction: <T>(fn: (m: typeof manager) => Promise<T>) => {
      const pending = tail.then(() => fn(manager));
      tail = pending.then(() => {}, () => {});
      return pending;
    },
  };
  const mocks: Record<string, unknown> = {
    uuid: { v4: () => `id-${++sequence}` },
    '../db': { AppDataSource, Conversation: 'conversation', ConversationCall: 'call', ConversationMember: 'member', ConversationSummary: 'summary', Message: 'message' },
    '../auth-client': {
      fetchUserInfo: async () => null,
      isMessagingBlocked: async (userId: string, peerId: string) => {
        if (lookupUnavailable) throw new Error('Auth unavailable');
        return blocks.has(`${userId}:${peerId}`) || blocks.has(`${peerId}:${userId}`);
      },
    },
    '../notifier': {
      notifyCallStarted: async (event: typeof notifications[number]) => { notifications.push(event); },
      notifyNewMessage: async (event: typeof messageEvents[number]) => { messageEvents.push(event); },
    },
    '../redis': { cacheDelete: async () => {}, cacheDeletePattern: async () => {} },
    './shared/conversation-context': { checkMembership: async () => ({ userId: 'A' }) },
  };
  const unread = { exports: {} };
  const unreadFilename = require.resolve('../conversations/shared/unread-messages');
  runInNewContext(readFileSync(unreadFilename, 'utf8'), {
    exports: unread.exports, module: unread, require: () => mocks['../db'],
  }, { filename: unreadFilename });
  mocks['./shared/unread-messages'] = unread.exports;
  const permissions = { exports: {} };
  const permissionsFilename = require.resolve('../shared/messaging-permissions');
  runInNewContext(readFileSync(permissionsFilename, 'utf8'), {
    exports: permissions.exports, module: permissions,
    require: (name: string) => mocks[name],
  }, { filename: permissionsFilename });
  mocks['../shared/messaging-permissions'] = permissions.exports;
  const filename = require.resolve('../conversations/direct-call.service');
  const result = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    exports: result.exports, module: result, Date: Clock, console,
    require: (name: string) => { if (!(name in mocks)) throw new Error(`Unexpected import: ${name}`); return mocks[name]; },
  }, { filename });
  return { service: result.exports as typeof import('../conversations/direct-call.service'), calls, messages, summaries, notifications, messageEvents,
    block: (blocker = 'A', blocked = 'B') => blocks.add(`${blocker}:${blocked}`),
    unblock: () => blocks.clear(), failLookup: () => { lookupUnavailable = true; },
    advance: (ms: number) => { now += ms; } };
}

test('either direction of blocking prevents both users from starting audio and video calls without ringing or call records', async () => {
  for (const blocker of ['A', 'B']) {
    const h = harness();
    h.block(blocker, blocker === 'A' ? 'B' : 'A');
    for (const caller of ['A', 'B']) {
      for (const type of ['AUDIO', 'VIDEO'] as const) {
        await assert.rejects(h.service.startCall(caller, 'direct', type), { code: 'USER_BLOCKED', statusCode: 403 });
      }
    }
    assert.equal(h.calls.size, 0);
    assert.equal(h.messages.length, 0);
    assert.equal(h.notifications.length, 0);
  }
});

test('blocking after a call starts prevents answering while allowing rejection and hangup', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'VIDEO');
  h.block('B', 'A');
  await assert.rejects(h.service.joinCall('B', 'direct', call.id), { code: 'USER_BLOCKED' });
  assert.equal(h.calls.get(call.id)?.participants.length, 1);
  assert.equal((await h.service.getDirectCall('B', 'direct', call.id)).status, 'ONGOING');
  await h.service.rejectCall('B', 'direct', call.id);
  await h.service.endCall('A', 'direct', call.id);
  assert.equal(h.calls.get(call.id)?.status, 'REJECTED');
  assert.equal(h.messages.length, 1);
});

test('the next heartbeat ends a connected call after either user blocks', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  await h.service.joinCall('B', 'direct', call.id);
  h.block();
  const result = await h.service.heartbeatCall('B', 'direct', call.id);
  assert.equal(result.status, 'ENDED');
  assert.equal(h.calls.get(call.id)?.endReason, 'blocked');
  assert.equal(h.notifications.filter(n => n.eventType === 'call_ended').length, 1);
  await h.service.heartbeatCall('A', 'direct', call.id);
  assert.equal(h.messages.length, 1, 'ending after a block must remain idempotent');
});

test('unblocking permits a new call immediately', async () => {
  const h = harness();
  h.block();
  await assert.rejects(h.service.startCall('B', 'direct', 'AUDIO'), { code: 'USER_BLOCKED' });
  h.unblock();
  const call = await h.service.startCall('B', 'direct', 'AUDIO');
  assert.equal(call.status, 'ONGOING');
  assert.equal(h.notifications.length, 1);
});

test('unavailable block state prevents starting, answering and signaling a call', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  h.failLookup();
  await assert.rejects(h.service.startCall('B', 'direct', 'VIDEO'), { code: 'BLOCK_STATUS_UNAVAILABLE', statusCode: 503 });
  await assert.rejects(h.service.joinCall('B', 'direct', call.id), { code: 'BLOCK_STATUS_UNAVAILABLE' });
  await assert.rejects(h.service.ensureDirectCallAllowed('A', 'direct'), { code: 'BLOCK_STATUS_UNAVAILABLE' });
  assert.equal(h.calls.get(call.id)?.participants.length, 1);
  assert.equal(h.notifications.length, 1);
});

test('ending before B answers records a missed call, zero talk time and one unread item for B', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'VIDEO');
  h.advance(5000);
  const ended = await h.service.endCall('A', 'direct', call.id);
  assert.equal(ended.status, 'MISSED');
  assert.equal(ended.durationSeconds, 0);
  assert.equal(h.messages[0].contentType, 'CALL');
  assert.equal(h.messages[0].metadata?.status, 'MISSED');
  assert.equal(h.messages[0].metadata?.callType, 'VIDEO');
  assert.equal(h.summaries.get('B')?.unreadCount, 1);
  assert.equal(h.summaries.get('A')?.unreadCount, 0);
  assert.equal(h.messageEvents[0].metadata?.callId, call.id);
});

test('a ringing call expires at 30 seconds even while the caller sends heartbeats', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  h.advance(15_000); await h.service.heartbeatCall('A', 'direct', call.id);
  h.advance(14_999); await h.service.expireDirectCalls();
  assert.equal(h.calls.get(call.id)?.status, 'ONGOING');
  h.advance(1); await h.service.expireDirectCalls();
  assert.equal(h.calls.get(call.id)?.status, 'MISSED');
  assert.equal(h.calls.get(call.id)?.endReason, 'no_answer');
});

test('closing or losing the caller browser expires an unanswered call without client cleanup', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  h.advance(20_000); await h.service.expireDirectCalls();
  assert.equal(h.calls.get(call.id)?.status, 'MISSED');
  assert.equal(h.calls.get(call.id)?.endReason, 'disconnected');
  assert.equal(h.summaries.get('B')?.unreadCount, 1);
});

test('answering records talk time from acceptance rather than the initial ringing time', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  h.advance(12_000); await h.service.joinCall('B', 'direct', call.id);
  h.advance(5000);
  const ended = await h.service.endCall('B', 'direct', call.id);
  assert.equal(ended.status, 'ENDED');
  assert.equal(ended.durationSeconds, 5);
});

test('answered calls with live heartbeats remain active past the ringing deadline', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  await h.service.joinCall('B', 'direct', call.id);
  for (let i = 0; i < 12; i++) {
    h.advance(10_000);
    for (const id of ['A', 'B']) await h.service.heartbeatCall(id, 'direct', call.id);
    await h.service.expireDirectCalls();
  }
  assert.equal(h.calls.get(call.id)?.status, 'ONGOING');
  assert.equal(h.messages.length, 0);
  await assert.rejects(h.service.startCall('B', 'direct', 'VIDEO'), /already an active call/);
});

test('simultaneous timeout and hangup requests publish exactly one call record', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  h.advance(30_000);
  await Promise.all([h.service.expireDirectCalls(), h.service.endCall('A', 'direct', call.id), h.service.endCall('B', 'direct', call.id)]);
  assert.equal(h.messages.length, 1);
  assert.equal(h.notifications.filter((n) => n.eventType === 'call_ended').length, 1);
  assert.equal(h.summaries.get('B')?.unreadCount, 1);
});

test('a late answer cannot revive an expired call and callback can start a new session', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'AUDIO');
  h.advance(30_000);
  await assert.rejects(h.service.joinCall('B', 'direct', call.id), /no longer active/);
  const callback = await h.service.startCall('B', 'direct', 'AUDIO');
  assert.notEqual(callback.id, call.id);
  assert.equal(callback.startedBy, 'B');
  assert.equal(callback.status, 'ONGOING');
});

test('rejecting a call persists a distinct rejected record instead of a completed call', async () => {
  const h = harness();
  const call = await h.service.startCall('A', 'direct', 'VIDEO');
  const rejected = await h.service.rejectCall('B', 'direct', call.id);
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(rejected.durationSeconds, 0);
  assert.equal(h.messages[0].metadata?.status, 'REJECTED');
});
