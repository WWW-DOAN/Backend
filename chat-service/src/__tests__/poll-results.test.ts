import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { ConversationPoll, PollVote } from '../db';
import type { UserInfo } from '../auth-client';
import { pollWithVotes } from '../conversations/shared/poll-results';

const poll = {
  id: 'poll', conversationId: 'group', createdBy: 'owner', question: 'Chọn công việc',
  options: ['slides', 'hosting', 'empty'].map(id => ({ id, label: id, votes: 99, createdAt: new Date() })),
  allowMultiple: true, isAnonymous: false, status: 'OPEN',
} as ConversationPoll;
const votes = [
  { id: 'a', pollId: 'poll', userId: 'a', optionIds: ['slides', 'hosting'] },
  { id: 'b', pollId: 'poll', userId: 'b', optionIds: ['slides'] },
  { id: 'c', pollId: 'poll', userId: 'c', optionIds: ['hosting'] },
] as PollVote[];
const users = new Map(['a', 'b', 'c'].map(id => [id, {
  id, displayName: `Thành viên ${id}`, avatarUrl: `/avatars/${id}.png`,
} as UserInfo]));

test('multiple choices count each participant once and associate their profile with every chosen option', () => {
  const result = pollWithVotes(poll, votes, 'a', users);
  assert.equal(result.totalVoters, 3);
  assert.equal(result.totalVotes, 4);
  assert.deepEqual(result.options.map(option => option.votes), [2, 2, 0]);
  assert.deepEqual(result.votersByOption?.slides.map(voter => voter.userId), ['a', 'b']);
  assert.deepEqual(result.votersByOption?.hosting.map(voter => voter.userId), ['a', 'c']);
  assert.equal(result.votersByOption?.slides[0].displayName, 'Thành viên a');
  assert.equal(result.votersByOption?.slides[0].avatarUrl, '/avatars/a.png');
  assert.equal(result.userVote?.id, 'a');
});

test('duplicate records, repeated options and empty ballots do not inflate results', () => {
  const result = pollWithVotes(poll, [
    ...votes, { ...votes[0], id: 'duplicate', optionIds: ['slides', 'slides', 'hosting'] },
    { ...votes[0], id: 'empty', userId: 'empty', optionIds: [] },
    { ...votes[0], id: 'removed', userId: 'removed', optionIds: ['deleted-option'] },
  ], 'empty', users);
  assert.equal(result.totalVoters, 3);
  assert.equal(result.totalVotes, 4);
  assert.deepEqual(result.options.map(option => option.votes), [2, 2, 0]);
  assert.equal(result.userVote, null);
});

test('withdrawing or changing a ballot updates both participants and the per-option lists', () => {
  const changed = pollWithVotes(poll, [{ ...votes[0], optionIds: ['hosting'] }, ...votes.slice(1)], 'a', users);
  assert.equal(changed.totalVoters, 3);
  assert.equal(changed.totalVotes, 3);
  assert.deepEqual(changed.votersByOption?.slides.map(voter => voter.userId), ['b']);
  const withdrawn = pollWithVotes(poll, votes.slice(1), 'a', users);
  assert.equal(withdrawn.totalVoters, 2);
  assert.equal(withdrawn.userVote, null);
  assert.deepEqual(withdrawn.votersByOption?.hosting.map(voter => voter.userId), ['c']);
});

function harness(filename: string, anonymous = false) {
  const storedPoll = { ...poll, isAnonymous: anonymous };
  const profileRequests: string[][] = [];
  let isMember = true;
  const pollQuery = {
    where() { return this; }, andWhere() { return this; }, orderBy() { return this; },
    limit() { return this; }, offset() { return this; }, getMany: async () => [storedPoll],
  };
  const repositories: Record<string, unknown> = {
    poll: { createQueryBuilder: () => pollQuery, findOneBy: async () => storedPoll },
    vote: { createQueryBuilder: () => ({ where: () => ({ getMany: async () => votes }) }), findBy: async () => votes },
    member: { findOneBy: async () => isMember ? { role: 'MEMBER' } : null },
  };
  const mocks: Record<string, unknown> = {
    '../db': { ConversationPoll: 'poll', PollVote: 'vote', ConversationMember: 'member', AppDataSource: { getRepository: (entity: string) => repositories[entity] } },
    '../auth-client': { fetchUsersInfo: async (ids: string[]) => { profileRequests.push(ids); return users; } },
    '../shared/poll-results': { pollWithVotes, getPollVoterIds: require('../conversations/shared/poll-results').getPollVoterIds },
    '../shared/conversation-context': {
      checkMembership: async () => { if (!isMember) throw new Error('You are not a member of this conversation'); },
      pollRepo: () => repositories.poll, voteRepo: () => repositories.vote,
    },
    axios: {}, uuid: {}, '../notifier': {}, '../redis': {}, './commands/misc.commands': {}, '../rabbitmq': {}, '../redis-messages': {}, './direct-call.service': {},
  };
  mocks['../../auth-client'] = mocks['../auth-client'];
  mocks['./shared/poll-results'] = mocks['../shared/poll-results'];
  mocks['./shared/poll-lifecycle'] = {};
  const resolved = require.resolve(filename);
  const result = { exports: {} };
  runInNewContext(readFileSync(resolved, 'utf8'), {
    exports: result.exports, module: result,
    require: (name: string) => { if (!(name in mocks)) throw new Error(`Unexpected import: ${name}`); return mocks[name]; },
  }, { filename: resolved });
  return { service: result.exports as typeof import('../conversations/queries/poll.queries'), profileRequests,
    denyMembership: () => { isMember = false; } };
}

for (const filename of ['../conversations/conversation.service', '../conversations/queries/poll.queries']) {
  test(`${filename}: list and detail include matching voter profiles and counts`, async () => {
    const h = harness(filename);
    const list = await h.service.listPolls('a', 'group');
    const detail = await h.service.getPollDetails('a', 'group', 'poll');
    assert.deepEqual(JSON.parse(JSON.stringify(list.data[0])), JSON.parse(JSON.stringify(detail)));
    assert.equal(detail.totalVoters, 3);
    assert.equal(detail.votersByOption?.hosting[1].displayName, 'Thành viên c');
    assert.equal(h.profileRequests.length, 2);
    assert.deepEqual(Array.from(h.profileRequests[0]).sort(), ['a', 'b', 'c']);
  });

  test(`${filename}: anonymous polls omit voter identities in list and detail`, async () => {
    const h = harness(filename, true);
    const list = await h.service.listPolls('a', 'group');
    const detail = await h.service.getPollDetails('a', 'group', 'poll');
    assert.equal(list.data[0].votersByOption, undefined);
    assert.equal(detail.votersByOption, undefined);
    assert.equal(detail.totalVoters, 3);
    assert.equal(detail.userVote?.userId, 'a');
    assert.ok(h.profileRequests.every(ids => ids.length === 0));
    assert.ok(!JSON.stringify(detail).includes('Thành viên b'));
  });

  test(`${filename}: members must be authorized before reading voters`, async () => {
    const h = harness(filename);
    h.denyMembership();
    await assert.rejects(h.service.listPolls('outsider', 'group'), /not a member/);
    await assert.rejects(h.service.getPollDetails('outsider', 'group', 'poll'), /not a member/);
    assert.equal(h.profileRequests.length, 0);
  });
}
