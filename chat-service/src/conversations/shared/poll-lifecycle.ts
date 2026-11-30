import { v4 as uuid } from 'uuid';
import type { DeepPartial, EntityManager } from 'typeorm';
import { AppDataSource, Conversation, ConversationMember, ConversationPoll, ConversationSummary, Message, PollVote } from '../../db';
import { fetchUserInfo } from '../../auth-client';
import { notifyNewMessage, notifySystemEvent } from '../../notifier';
import { cacheDelete, cacheDeletePattern } from '../../redis';
import { checkMembership } from './conversation-context';
import { pollWithVotes } from './poll-results';
import { countUnreadMessages } from './unread-messages';

export const MAX_OPEN_POLLS = 5;

async function checkPollCapacity(manager: EntityManager, conversationId: string, excludePollId?: string) {
  // Lock the conversation so simultaneous creations share the same five slots.
  const conversation = await manager.getRepository(Conversation).findOne({
    where: { id: conversationId }, lock: { mode: 'pessimistic_write' },
  });
  if (!conversation) throw new Error('Conversation not found');
  const query = manager.getRepository(ConversationPoll).createQueryBuilder('poll')
    .where('poll.conversation_id = :conversationId', { conversationId })
    .andWhere('poll.status = :status', { status: 'OPEN' })
    .andWhere('(poll.expires_at IS NULL OR poll.expires_at > :now)', { now: new Date() });
  if (excludePollId) query.andWhere('poll.id != :excludePollId', { excludePollId });
  if (await query.getCount() >= MAX_OPEN_POLLS) {
    throw new Error('Mỗi nhóm chỉ được có tối đa 5 cuộc bình chọn đang mở. Hãy đóng một cuộc bình chọn trước khi tạo thêm.');
  }
}

export async function createPollWithinLimit(data: DeepPartial<ConversationPoll> & { conversationId: string }) {
  return AppDataSource.transaction(async manager => {
    await checkPollCapacity(manager, data.conversationId);
    const polls = manager.getRepository(ConversationPoll);
    return polls.save(polls.create(data));
  });
}

export async function updatePollWithinLimit(poll: ConversationPoll, updates: Partial<ConversationPoll>) {
  const reactivating = updates.expiresAt && updates.expiresAt > new Date()
    && poll.expiresAt && poll.expiresAt <= new Date();
  if (reactivating) {
    await AppDataSource.transaction(async manager => {
      await checkPollCapacity(manager, poll.conversationId, poll.id);
      await manager.getRepository(ConversationPoll).update(poll.id, updates);
    });
  } else {
    await AppDataSource.getRepository(ConversationPoll).update(poll.id, updates);
  }
}

export async function recordPollVote(userId: string, conversationId: string, pollId: string, optionIds?: string[]) {
  await checkMembership(userId, conversationId);
  const actor = await fetchUserInfo(userId).catch(() => null);
  const result = await AppDataSource.transaction(async manager => {
    const conversations = manager.getRepository(Conversation);
    const conversation = await conversations.findOne({
      where: { id: conversationId }, lock: { mode: 'pessimistic_write' },
    });
    if (!conversation) throw new Error('Conversation not found');
    const polls = manager.getRepository(ConversationPoll);
    const votes = manager.getRepository(PollVote);
    const poll = await polls.findOne({
      where: { id: pollId, conversationId }, lock: { mode: 'pessimistic_write' },
    });
    if (!poll) throw new Error('Poll not found');
    if (poll.status !== 'OPEN') throw new Error('Poll is closed');
    if (poll.expiresAt && poll.expiresAt <= new Date()) throw new Error('Poll has expired');

    const selected = optionIds === undefined ? undefined : [...new Set(optionIds)];
    if (selected) {
      if (!selected.length || selected.some(id => !poll.options.some(option => option.id === id))) {
        throw new Error('Invalid option IDs');
      }
      if (!poll.allowMultiple && selected.length > 1) throw new Error('This poll does not allow multiple selections');
      if (selected.length > 20) throw new Error('Cannot select more than 20 options');
    }
    const previous = await votes.findOneBy({ pollId, userId });
    if (!selected && !previous) return null;
    if (selected && previous && selected.length === previous.optionIds.length
      && selected.every(id => previous.optionIds.includes(id))) return null;

    await votes.delete({ pollId, userId });
    if (selected) await votes.save(votes.create({ id: uuid(), pollId, userId, optionIds: selected }));
    const allVotes = await votes.findBy({ pollId });
    await polls.update(pollId, { options: pollWithVotes(poll, allVotes, userId).options });

    const action = !selected ? 'withdrawn' : previous ? 'changed' : 'voted';
    const eventType = action === 'withdrawn' ? 'POLL_VOTE_WITHDRAWN' : action === 'changed' ? 'POLL_VOTE_CHANGED' : 'POLL_VOTED';
    const name = poll.isAnonymous ? 'Một thành viên' : actor?.displayName || 'Một thành viên';
    const verb = action === 'withdrawn' ? 'đã thu hồi bình chọn' : action === 'changed' ? 'đã thay đổi bình chọn' : 'đã bình chọn';
    const now = new Date();
    const messages = manager.getRepository(Message);
    const message = await messages.save(messages.create({
      id: uuid(), conversationId, senderId: poll.isAnonymous ? 'SYSTEM' : userId,
      contentType: 'SYSTEM', content: `${name} ${verb} trong "${poll.question}"`,
      type: 'system', messageType: 'system', systemEventType: eventType, createdAt: now, updatedAt: now,
      metadata: {
        poll_id: poll.id, poll_question: poll.question, actor_name: name,
        ...(poll.isAnonymous ? {} : { actor_id: userId }), is_anonymous: poll.isAnonymous, action,
      },
    }));

    const membersRepo = manager.getRepository(ConversationMember);
    const members = await membersRepo.find({ where: { conversationId }, order: { userId: 'ASC' } });
    const summaries = manager.getRepository(ConversationSummary);
    for (const member of members) {
      // Share the member lock used by message consumers and read receipts.
      await membersRepo.findOneOrFail({
        where: { conversationId, userId: member.userId }, lock: { mode: 'pessimistic_write' },
      });
      const where = { userId: member.userId, conversationId };
      const existing = await summaries.findOneBy(where);
      const unreadCount = await countUnreadMessages(manager, conversationId, member.userId);
      const preview = {
        lastMessageId: message.id, lastMessagePreview: message.content, lastMessageAt: message.createdAt,
        lastSenderId: message.senderId, lastSenderName: name,
      };
      if (existing) {
        if (!existing.lastMessageAt || existing.lastMessageAt <= message.createdAt) await summaries.update(where, { ...preview, unreadCount });
        else await summaries.update(where, { unreadCount });
      } else {
        await summaries.upsert({
          ...where, ...preview, unreadCount, conversationType: conversation.type,
          conversationTitle: conversation.title, conversationAvatar: conversation.avatarUrl,
        }, ['userId', 'conversationId']);
      }
    }
    await conversations.update(conversationId, {
      lastMessageId: message.id, lastMessageAt: message.createdAt, lastMessagePreview: message.content,
    });
    return { message, memberIds: members.map(member => member.userId) };
  });
  if (result) {
    const { message, memberIds } = result;
    // Refresh both history and every member's sidebar before broadcasting.
    await Promise.allSettled([
      cacheDelete(`msgs:${conversationId}`),
      ...memberIds.map(id => cacheDeletePattern(`convlist:${id}:*`)),
    ]);
    await Promise.allSettled([
      notifySystemEvent({
        messageId: message.id, conversationId, senderId: message.senderId,
        systemEventType: message.systemEventType!, metadata: message.metadata ?? {},
      }, message.createdAt.toISOString()),
      notifyNewMessage({
        messageId: message.id, conversationId, senderId: message.senderId,
        senderName: String(message.metadata?.actor_name || 'Một thành viên'), receiverIds: memberIds,
        content: message.content, contentType: 'SYSTEM', createdAt: message.createdAt.toISOString(),
        metadata: { ...message.metadata, system_event_type: message.systemEventType },
      }),
    ]);
  }
}
