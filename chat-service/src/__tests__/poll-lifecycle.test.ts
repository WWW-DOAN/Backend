import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { ConversationPoll, ConversationSummary, Message, PollVote } from '../db';
import { pollWithVotes } from '../conversations/shared/poll-results';

function harness() {
  const polls = new Map<string, ConversationPoll>();
  const votes: PollVote[] = [];
  const messages: Message[] = [];
  const events: Array<{ messageId: string; senderId: string; metadata?: Record<string, unknown> }> = [];
  const personalEvents: Array<{ messageId: string; senderId: string; receiverIds: string[]; metadata?: Record<string, unknown> }> = [];
  const invalidated: string[] = [];
  const listInvalidations: string[] = [];
  const conversation = { id: 'group', type: 'GROUP', title: 'Nhóm bình chọn', lastMessageId: 'recalled', lastMessageAt: new Date(0), lastMessagePreview: 'Đã thu hồi tin nhắn' };
  const members = ['a', 'b', 'c'].map(userId => ({ userId, conversationId: 'group', lastReadAt: new Date(0) }));
  const history = ['a', 'a', 'b'].map((senderId, index) => ({ id: `old-${index}`, conversationId: 'group', senderId, contentType: 'TEXT', createdAt: new Date(1) } as Message));
  let now = Date.now();
  class Clock extends Date {
    constructor(value?: string | number | Date) { super(value === undefined ? now : new Date(value).getTime()); }
  }
  const summaries = new Map(members.map((member, index) => [member.userId, {
    userId: member.userId, conversationId: member.conversationId, createdAt: new Date(0), updatedAt: new Date(0),
    lastMessageId: 'recalled', lastMessageAt: new Date(0), lastMessagePreview: 'Đã thu hồi tin nhắn', unreadCount: index + 1,
  } as ConversationSummary]));
  let sequence = 0;
  let member = true;
  let failMessage = false;
  const pollRepo = {
    create: (data: ConversationPoll) => ({ ...data, status: data.status || 'OPEN' }),
    save: async (data: ConversationPoll) => { polls.set(data.id, structuredClone(data)); return data; },
    findOne: async ({ where }: { where: { id: string; conversationId: string } }) => {
      const poll = polls.get(where.id);
      return poll?.conversationId === where.conversationId ? structuredClone(poll) : null;
    },
    update: async (id: string, data: Partial<ConversationPoll>) => { Object.assign(polls.get(id)!, data); },
    createQueryBuilder: () => {
      const params: Record<string, unknown> = {};
      const query = {
        where: (_sql: string, values: object) => { Object.assign(params, values); return query; },
        andWhere: (_sql: string, values: object) => { Object.assign(params, values); return query; },
        getCount: async () => [...polls.values()].filter(poll => poll.conversationId === params.conversationId
          && poll.id !== params.excludePollId && poll.status === 'OPEN'
          && (!poll.expiresAt || poll.expiresAt > (params.now as Date))).length,
      };
      return query;
    },
  };
  const repos: Record<string, unknown> = {
    conversation: { findOne: async () => conversation, update: async (_id: string, data: object) => { Object.assign(conversation, data); } }, poll: pollRepo,
    member: { find: async () => members, findOneOrFail: async ({ where }: { where: { userId: string } }) => members.find(member => member.userId === where.userId) },
    summary: {
      findOneBy: async ({ userId }: { userId: string }) => summaries.get(userId),
      update: async ({ userId }: { userId: string }, data: object) => { Object.assign(summaries.get(userId)!, data); },
      upsert: async (data: ConversationSummary) => { summaries.set(data.userId, data); },
    },
    vote: {
      create: (data: PollVote) => data,
      save: async (data: PollVote) => { votes.push(data); return data; },
      findOneBy: async (where: { pollId: string; userId: string }) => votes.find(vote => vote.pollId === where.pollId && vote.userId === where.userId),
      findBy: async ({ pollId }: { pollId: string }) => votes.filter(vote => vote.pollId === pollId),
      delete: async (where: { pollId: string; userId: string }) => {
        for (let index = votes.length - 1; index >= 0; index--) {
          if (votes[index].pollId === where.pollId && votes[index].userId === where.userId) votes.splice(index, 1);
        }
      },
    },
    message: { create: (data: Message) => data, save: async (data: Message) => {
      if (failMessage) throw new Error('Database write failed');
      messages.push(data); return data;
    }, createQueryBuilder: () => {
      let readerId = '';
      const query = {
        innerJoin: (_entity: unknown, _alias: string, _sql: string, params: { userId: string }) => { readerId = params.userId; return query; },
        where: () => query, andWhere: () => query,
        getCount: async () => [...history, ...messages].filter(message => message.senderId !== readerId
          && message.createdAt > members.find(member => member.userId === readerId)!.lastReadAt
          && (message.contentType !== 'SYSTEM' || ['POLL_VOTED', 'POLL_VOTE_CHANGED', 'POLL_VOTE_WITHDRAWN'].includes(message.systemEventType || ''))).length,
      };
      return query;
    } },
  };
  let tail: Promise<unknown> = Promise.resolve();
  const manager = { getRepository: (entity: string) => repos[entity] };
  const mocks: Record<string, unknown> = {
    uuid: { v4: () => `id-${++sequence}` },
    '../../db': {
      Conversation: 'conversation', ConversationMember: 'member', ConversationSummary: 'summary', ConversationPoll: 'poll', PollVote: 'vote', Message: 'message',
      AppDataSource: { ...manager, transaction: (fn: (m: typeof manager) => Promise<unknown>) => {
        const pending = tail.then(() => fn(manager));
        tail = pending.catch(() => {}); return pending;
      } },
    },
    '../../auth-client': { fetchUserInfo: async () => ({ displayName: 'Nguyễn Văn An' }) },
    '../../notifier': { notifySystemEvent: async (event: typeof events[number]) => {
      assert.ok(messages.some(message => message.id === event.messageId), 'publish only persisted notices'); events.push(event);
    }, notifyNewMessage: async (event: typeof personalEvents[number]) => { personalEvents.push(event); } },
    '../../redis': {
      cacheDelete: async (key: string) => { invalidated.push(key); },
      cacheDeletePattern: async (key: string) => { listInvalidations.push(key); },
    },
    './conversation-context': { checkMembership: async () => { if (!member) throw new Error('Not a member'); } },
    './poll-results': { pollWithVotes },
  };
  const unread = { exports: {} };
  const unreadFilename = require.resolve('../conversations/shared/unread-messages');
  runInNewContext(readFileSync(unreadFilename, 'utf8'), {
    exports: unread.exports, module: unread, require: () => mocks['../../db'],
  }, { filename: unreadFilename });
  mocks['./unread-messages'] = unread.exports;
  const filename = require.resolve('../conversations/shared/poll-lifecycle');
  const result = { exports: {} };
  runInNewContext(readFileSync(filename, 'utf8'), {
    exports: result.exports, module: result, Date: Clock,
    require: (name: string) => { if (!(name in mocks)) throw new Error(`Unexpected import: ${name}`); return mocks[name]; },
  }, { filename });
  const poll = (id = 'poll', extra: Partial<ConversationPoll> = {}) => ({
    id, conversationId: 'group', createdBy: 'owner', question: 'Chọn công việc', status: 'OPEN', allowMultiple: true,
    allowAddOption: false, isAnonymous: false, options: ['slides', 'hosting'].map(id => ({ id, label: id, votes: 0, createdAt: new Date() })),
    ...extra,
  } as ConversationPoll);
  return { service: result.exports as typeof import('../conversations/shared/poll-lifecycle'), polls, votes, messages, history, members, events, personalEvents, invalidated, listInvalidations, conversation, summaries, poll,
    advance: (ms: number) => { now += ms; },
    denyMember: () => { member = false; }, failMessage: () => { failMessage = true; } };
}

test('a group can open five polls and the sixth is rejected', async () => {
  const h = harness();
  for (let index = 0; index < 5; index++) await h.service.createPollWithinLimit(h.poll(`poll-${index}`));
  await assert.rejects(h.service.createPollWithinLimit(h.poll('sixth')), /tối đa 5/);
  assert.equal(h.polls.size, 5);
});

test('closed, expired and other-group polls do not consume open slots', async () => {
  const h = harness();
  h.polls.set('closed', h.poll('closed', { status: 'CLOSED' }));
  h.polls.set('expired', h.poll('expired', { expiresAt: new Date(Date.now() - 1000) }));
  for (let index = 0; index < 5; index++) h.polls.set(`other-${index}`, h.poll(`other-${index}`, { conversationId: 'other' }));
  await h.service.createPollWithinLimit(h.poll('new'));
  assert.ok(h.polls.has('new'));
});

test('simultaneous creations at four polls can fill only one remaining slot', async () => {
  const h = harness();
  for (let index = 0; index < 4; index++) h.polls.set(`poll-${index}`, h.poll(`poll-${index}`));
  const results = await Promise.allSettled([h.service.createPollWithinLimit(h.poll('fifth')), h.service.createPollWithinLimit(h.poll('sixth'))]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(h.polls.size, 5);
});

test('extending an expired poll cannot bypass the five-open-poll limit', async () => {
  const h = harness();
  for (let index = 0; index < 5; index++) h.polls.set(`poll-${index}`, h.poll(`poll-${index}`));
  const expired = h.poll('expired', { expiresAt: new Date(Date.now() - 1000) });
  h.polls.set(expired.id, expired);
  await assert.rejects(h.service.updatePollWithinLimit(expired, { expiresAt: new Date(Date.now() + 60_000) }), /tối đa 5/);
});

test('voting, changing and withdrawing persist named notices and publish exactly once per change', async () => {
  const h = harness();
  h.polls.set('poll', h.poll());
  await h.service.recordPollVote('a', 'group', 'poll', ['slides', 'hosting']);
  await h.service.recordPollVote('a', 'group', 'poll', ['hosting', 'slides']);
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].systemEventType, 'POLL_VOTED');
  assert.match(h.messages[0].content, /Nguyễn Văn An đã bình chọn/);
  assert.equal(h.messages[0].metadata?.actor_id, 'a');
  await h.service.recordPollVote('a', 'group', 'poll', ['hosting']);
  assert.equal(h.messages[1].systemEventType, 'POLL_VOTE_CHANGED');
  await h.service.recordPollVote('a', 'group', 'poll');
  await h.service.recordPollVote('a', 'group', 'poll');
  assert.equal(h.messages[2].systemEventType, 'POLL_VOTE_WITHDRAWN');
  assert.equal(h.events.length, 3);
  assert.equal(h.personalEvents.length, 3);
  assert.deepEqual(Array.from(h.personalEvents[0].receiverIds), ['a', 'b', 'c']);
  assert.equal(h.personalEvents[0].metadata?.system_event_type, 'POLL_VOTED');
  assert.equal(h.messages.length, 3);
  assert.deepEqual(h.invalidated, ['msgs:group', 'msgs:group', 'msgs:group']);
  assert.equal(h.votes.length, 0);
});

test('anonymous activity notices include neither the name nor the voter ID', async () => {
  const h = harness();
  h.polls.set('poll', h.poll('poll', { isAnonymous: true }));
  await h.service.recordPollVote('secret-user', 'group', 'poll', ['slides']);
  const serialized = JSON.stringify([h.messages, h.events, h.personalEvents]);
  assert.ok(!serialized.includes('secret-user'));
  assert.ok(!serialized.includes('Nguyễn Văn An'));
  assert.match(h.messages[0].content, /Một thành viên đã bình chọn/);
  for (const summary of h.summaries.values()) {
    assert.equal(summary.lastSenderId, 'SYSTEM');
    assert.equal(summary.lastSenderName, 'Một thành viên');
    assert.ok(!summary.lastMessagePreview?.includes('Nguyễn Văn An'));
  }
});

test('voting replaces a recalled preview and adds each poll activity to other members unread counts', async () => {
  const h = harness();
  h.polls.set('poll', h.poll());
  let changes = 0;
  for (const choice of [['slides'], ['hosting'], undefined]) {
    await h.service.recordPollVote('a', 'group', 'poll', choice);
    changes++;
    const message = h.messages[h.messages.length - 1];
    assert.equal(h.conversation.lastMessageId, message.id);
    assert.equal(h.conversation.lastMessagePreview, message.content);
    for (const [index, userId] of ['a', 'b', 'c'].entries()) {
      const summary = h.summaries.get(userId)!;
      assert.equal(summary.lastMessageId, message.id);
      assert.equal(summary.lastMessagePreview, message.content);
      assert.equal(summary.lastMessageAt?.getTime(), message.createdAt.getTime());
      assert.equal(summary.lastSenderId, 'a');
      assert.equal(summary.unreadCount, index + 1 + (userId === 'a' ? 0 : changes));
    }
  }
  assert.equal(h.listInvalidations.length, 9);
  for (const userId of ['a', 'b', 'c']) assert.equal(h.listInvalidations.filter(key => key === `convlist:${userId}:*`).length, 3);
});

test('a poll in a conversation without summaries creates sidebar rows for all members', async () => {
  const h = harness();
  h.polls.set('poll', h.poll());
  h.summaries.clear();
  await h.service.recordPollVote('a', 'group', 'poll', ['slides']);
  assert.equal(h.summaries.size, 3);
  for (const summary of h.summaries.values()) {
    assert.equal(summary.conversationType, 'GROUP');
    assert.equal(summary.conversationTitle, 'Nhóm bình chọn');
    assert.equal(summary.lastMessageId, h.messages[0].id);
    assert.equal(summary.unreadCount, summary.userId === 'a' ? 1 : summary.userId === 'b' ? 3 : 4);
  }
});

test('unread poll activities respect read cursors, exclude the voter and ignore duplicate submissions', async () => {
  const h = harness();
  h.history.length = 0;
  h.polls.set('poll', h.poll());
  await h.service.recordPollVote('a', 'group', 'poll', ['slides']);
  await h.service.recordPollVote('a', 'group', 'poll', ['slides']);
  assert.deepEqual(['a', 'b', 'c'].map(id => h.summaries.get(id)!.unreadCount), [0, 1, 1]);
  h.members.find(member => member.userId === 'b')!.lastReadAt = h.messages[0].createdAt;
  h.advance(1000);
  await h.service.recordPollVote('a', 'group', 'poll', ['hosting']);
  assert.deepEqual(['a', 'b', 'c'].map(id => h.summaries.get(id)!.unreadCount), [0, 1, 2]);
  h.members.find(member => member.userId === 'c')!.lastReadAt = h.messages[1].createdAt;
  h.advance(1000);
  await h.service.recordPollVote('a', 'group', 'poll');
  await h.service.recordPollVote('a', 'group', 'poll');
  assert.deepEqual(['a', 'b', 'c'].map(id => h.summaries.get(id)!.unreadCount), [0, 2, 1]);
});

test('unauthorized, closed, expired and invalid votes never publish activity', async () => {
  const h = harness();
  h.polls.set('poll', h.poll());
  await assert.rejects(h.service.recordPollVote('a', 'group', 'poll', ['unknown']), /Invalid/);
  h.polls.set('poll', h.poll('poll', { status: 'CLOSED' }));
  await assert.rejects(h.service.recordPollVote('a', 'group', 'poll', ['slides']), /closed/);
  h.polls.set('poll', h.poll('poll', { expiresAt: new Date(Date.now() - 1000) }));
  await assert.rejects(h.service.recordPollVote('a', 'group', 'poll', ['slides']), /expired/);
  h.denyMember();
  await assert.rejects(h.service.recordPollVote('a', 'group', 'poll', ['slides']), /member/);
  assert.equal(h.events.length, 0);
  assert.equal(h.messages.length, 0);
});

test('a failed notice write does not broadcast an unsaved activity', async () => {
  const h = harness();
  h.polls.set('poll', h.poll());
  h.failMessage();
  await assert.rejects(h.service.recordPollVote('a', 'group', 'poll', ['slides']), /Database write failed/);
  assert.equal(h.events.length, 0);
  assert.equal(h.invalidated.length, 0);
});
