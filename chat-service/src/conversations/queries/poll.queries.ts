import {
  checkMembership,
  pollRepo,
  voteRepo,
} from '../shared/conversation-context';
import { fetchUsersInfo } from '../../auth-client';
import type { PollVote } from '../../db';
import { getPollVoterIds, pollWithVotes } from '../shared/poll-results';

export async function listPolls(
  userId: string,
  conversationId: string,
  status?: string,
  page: number = 1,
  limit: number = 20
) {
  await checkMembership(userId, conversationId);

  const offset = (page - 1) * limit;

  const qb = pollRepo()
    .createQueryBuilder('p')
    .where('p.conversation_id = :conversationId', { conversationId });

  if (status) {
    qb.andWhere('p.status = :status', { status });
    if (status === 'OPEN') qb.andWhere('(p.expires_at IS NULL OR p.expires_at > :now)', { now: new Date() });
  }

  const polls = await qb
    .orderBy('p.created_at', 'DESC')
    .limit(limit)
    .offset(offset)
    .getMany();

  if (polls.length === 0) {
    return {
      data: [],
      meta: {
        total: 0,
        page,
        limit,
        totalPages: 0,
        hasNext: false,
        hasPrev: page > 1,
      },
    };
  }

  const pollIds = polls.map((p) => p.id);
  const votes =
    pollIds.length > 0
      ? await voteRepo()
          .createQueryBuilder('v')
          .where('v.poll_id IN (:...ids)', { ids: pollIds })
          .getMany()
      : [];

  const users = await fetchUsersInfo(getPollVoterIds(polls, votes));
  const voteMap = new Map<string, PollVote[]>();
  votes.forEach(vote => {
    if (!voteMap.has(vote.pollId)) voteMap.set(vote.pollId, []);
    voteMap.get(vote.pollId)!.push(vote);
  });

  return {
    data: polls.map(poll => pollWithVotes(poll, voteMap.get(poll.id) || [], userId, users)),
    meta: {
      total: polls.length,
      page,
      limit,
      totalPages: Math.ceil(polls.length / limit),
      hasNext: polls.length >= limit,
      hasPrev: page > 1,
    },
  };
}

export async function getPollDetails(
  userId: string,
  conversationId: string,
  pollId: string
) {
  await checkMembership(userId, conversationId);

  const poll = await pollRepo().findOneBy({ id: pollId, conversationId });
  if (!poll) {
    throw new Error('Poll not found');
  }

  const votes = await voteRepo().findBy({ pollId });
  const users = await fetchUsersInfo(getPollVoterIds([poll], votes));
  return pollWithVotes(poll, votes, userId, users);
}
