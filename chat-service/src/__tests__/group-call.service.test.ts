import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { ConversationCall } from '../db';

function harness(options: { peers?: string[]; unavailable?: boolean; logFailure?: boolean } = {}) {
  const oldJoin = new Date(Date.now() - 120_000);
  const initial = {
    id: 'call', conversationId: 'group', startedBy: 'host', type: 'AUDIO', status: 'ONGOING',
    startedAt: oldJoin, participants: [{ userId: 'host', joinedAt: oldJoin }, { userId: 'member', joinedAt: oldJoin }],
  } as ConversationCall;
  const calls = new Map([[initial.id, initial]]);
  const notifications: { eventType: string; callId: string }[] = [];
  const logs: unknown[] = [];
  const closedRooms: string[] = [];
  const find = async (where: Record<string, unknown>) => {
    const call = [...calls.values()].find((c) => Object.entries(where).every(([key, value]) => c[key as keyof ConversationCall] === value));
    return call ? structuredClone(call) : null;
  };
  const callRepo = {
    findOne: ({ where }: { where: Record<string, unknown> }) => find(where), findOneBy: find,
    create: (call: ConversationCall) => call,
    save: async (call: ConversationCall) => { calls.set(call.id, structuredClone(call)); return call; },
  };
  const manager = { getRepository: (entity: string) => entity === 'call' ? callRepo : {
    findOneBy: async () => entity === 'conversation' ? { type: 'GROUP' } : null,
    findOneOrFail: async () => ({ id: 'group' }),
  } };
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
    uuid: { v4: () => 'new-call' },
    axios: { get: async () => {
      if (options.unavailable) throw new Error('SFU unavailable');
      return { data: { peerIds: options.peers ?? [] } };
    }, post: async (url: string) => { closedRooms.push(url); } },
    '../db': { AppDataSource, Conversation: 'conversation', ConversationCall: 'call', ConversationSettings: 'settings' },
    '../auth-client': { fetchUserInfo: async () => null },
    '../notifier': { notifyCallStarted: async (event: typeof notifications[number]) => { notifications.push(event); } },
    '../config': { config: { realtimeService: { internalApiKey: 'test-key' } } },
    './shared/conversation-context': {
      checkMembership: async () => ({ role: 'OWNER' }),
      memberRepo: () => ({ findBy: async () => [{ userId: 'host' }, { userId: 'member' }] }),
      persistAndNotifySystemEvent: async (...args: unknown[]) => {
        if (options.logFailure) throw new Error('Log storage unavailable');
        logs.push(args);
      },
    },
  };
  const filename = require.resolve('../conversations/group-call.service');
  const result = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    exports: result.exports, module: result, process: { env: {} }, console: { warn() {} },
    require: (name: string) => {
      if (!(name in mocks)) throw new Error(`Unexpected import: ${name}`);
      return mocks[name];
    },
  }, { filename });
  return { service: result.exports as typeof import('../conversations/group-call.service'), calls, notifications, logs, closedRooms };
}

test('leaving preserves a group call while another participant remains connected', async () => {
  const h = harness({ peers: ['host', 'member'] });
  const result = await h.service.leaveGroupCall('host', 'group', 'call');
  assert.equal(result.session.status, 'ACTIVE');
  assert.ok(result.participants.find((p) => p.userId === 'host')?.leftAt);
  assert.equal(h.notifications.length, 0);
  assert.equal(h.closedRooms.length, 0);
});

test('the last departure ends a call once, including simultaneous and repeated leave requests', async () => {
  const h = harness({ peers: ['host', 'member'] });
  await Promise.all(['host', 'member'].map((id) => h.service.leaveGroupCall(id, 'group', 'call')));
  await h.service.leaveGroupCall('member', 'group', 'call');
  assert.equal(h.calls.get('call')?.status, 'ENDED');
  assert.ok(h.calls.get('call')?.participants.every((p) => p.leftAt));
  assert.equal(h.notifications.filter((n) => n.eventType === 'call_ended').length, 1);
  assert.equal(h.logs.length, 1);
  assert.equal(h.closedRooms.length, 1);
});

test('the last connected user leaving also removes stale disconnected participants', async () => {
  const h = harness({ peers: ['host'] });
  const result = await h.service.leaveGroupCall('host', 'group', 'call');
  assert.equal(result.session.status, 'ENDED');
  assert.equal(h.notifications[0].eventType, 'call_ended');
});

test('reading an empty SFU room repairs a stale ongoing call after a restart', async () => {
  const h = harness();
  assert.equal(await h.service.getActiveGroupCall('host', 'group'), null);
  assert.equal(await h.service.getActiveGroupCall('host', 'group'), null);
  assert.equal(h.calls.get('call')?.status, 'ENDED');
  assert.equal(h.logs.length, 1);
  assert.equal(h.closedRooms.length, 1);
});

test('connected calls remain active regardless of their age', async () => {
  const h = harness({ peers: ['host', 'member'] });
  h.calls.get('call')!.startedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
  assert.equal((await h.service.getActiveGroupCall('host', 'group'))?.session.status, 'ACTIVE');
});

test('a participant joining the SFU has a grace period before being removed', async () => {
  const h = harness();
  h.calls.get('call')!.participants = [{ userId: 'host', joinedAt: new Date() }];
  assert.equal((await h.service.getActiveGroupCall('host', 'group'))?.session.status, 'ACTIVE');
  assert.equal(h.closedRooms.length, 0);
});

test('unavailable SFU state preserves participants while explicit departures still end the call', async () => {
  const h = harness({ unavailable: true });
  assert.equal((await h.service.getActiveGroupCall('host', 'group'))?.session.status, 'ACTIVE');
  await h.service.leaveGroupCall('host', 'group', 'call');
  assert.equal((await h.service.leaveGroupCall('member', 'group', 'call')).session.status, 'ENDED');
});

test('starting a group call replaces a stale empty session', async () => {
  const h = harness();
  const result = await h.service.createGroupCall('host', 'group', 'VIDEO');
  assert.equal(result.session.id, 'new-call');
  assert.equal(result.session.type, 'VIDEO');
  assert.equal(result.session.status, 'ACTIVE');
  assert.equal(h.calls.get('call')?.status, 'ENDED');
});

test('log failures do not prevent ended notifications or SFU cleanup', async () => {
  const h = harness({ logFailure: true });
  assert.equal(await h.service.getActiveGroupCall('host', 'group'), null);
  assert.equal(h.notifications[0].eventType, 'call_ended');
  assert.equal(h.closedRooms.length, 1);
});
