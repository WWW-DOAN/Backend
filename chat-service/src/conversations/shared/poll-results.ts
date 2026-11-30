import type { UserInfo } from '../../auth-client';
import type { ConversationPoll, PollVote } from '../../db';

export function getPollVoterIds(polls: ConversationPoll[], votes: PollVote[]): string[] {
  const publicPolls = new Set(polls.filter(poll => !poll.isAnonymous).map(poll => poll.id));
  return [...new Set(votes.filter(vote => publicPolls.has(vote.pollId)).map(vote => vote.userId))];
}

export function pollWithVotes(
  poll: ConversationPoll,
  votes: PollVote[],
  userId: string,
  users: Map<string, UserInfo> = new Map()
) {
  // Count a person once per option, even if old data contains duplicate votes.
  const votersByOption = Object.fromEntries(poll.options.map(option => {
    const voterIds = [...new Set(votes.filter(vote => vote.optionIds.includes(option.id)).map(vote => vote.userId))];
    return [option.id, voterIds.map(id => ({
      userId: id,
      displayName: users.get(id)?.displayName || 'Thành viên',
      avatarUrl: users.get(id)?.avatarUrl || null,
    }))];
  }));
  const options = poll.options.map(option => ({ ...option, votes: votersByOption[option.id].length }));
  const validIds = new Set(options.map(option => option.id));
  const activeVotes = votes.filter(vote => vote.optionIds.some(id => validIds.has(id)));

  return {
    ...poll,
    options,
    totalVotes: options.reduce((sum, option) => sum + option.votes, 0),
    totalVoters: new Set(activeVotes.map(vote => vote.userId)).size,
    votersByOption: poll.isAnonymous ? undefined : votersByOption,
    userVote: activeVotes.find(vote => vote.userId === userId) || null,
  };
}
