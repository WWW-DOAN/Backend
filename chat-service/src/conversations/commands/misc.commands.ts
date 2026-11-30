import { fetchUserInfo } from '../../auth-client';
import { AppDataSource, ConversationMember, ConversationSummary, Message, ConversationFeatures, ConversationPermissions, ConversationPolicies } from '../../db';
import { cacheDeletePattern } from '../../redis';
import {
  checkAdminPermission,
  checkMembership,
  checkOwnerPermission,
  conversationRepo,
  invalidateConversationListCache,
  memberRepo,
  persistAndNotifySystemEvent,
  pinnedRepo,
  settingsRepo,
  summaryRepo,
} from '../shared/conversation-context';

export async function markAsRead(
  userId: string,
  conversationId: string,
  messageId?: string,
) {
  await checkMembership(userId, conversationId);
  const target = messageId
    ? await AppDataSource.getRepository(Message).findOneBy({ id: messageId, conversationId })
    : await AppDataSource.getRepository(Message).findOne({ where: { conversationId }, order: { createdAt: 'DESC', id: 'DESC' } });
  if (!target) {
    if (messageId) throw new Error('Message not found in this conversation');
    return { unreadCount: 0 };
  }
  const result = await AppDataSource.transaction(async (manager) => {
    const members = manager.getRepository(ConversationMember);
    await members.findOneOrFail({ where: { conversationId, userId }, lock: { mode: 'pessimistic_write' } });
    // Copy the timestamp inside MariaDB. Passing it through JS Date truncates
    // microseconds, which makes the acknowledged message count as unread again.
    await manager.query(`
      UPDATE conversation_members AS reader
      INNER JOIN messages AS target ON target.conversation_id = reader.conversation_id AND target.id = ?
      SET reader.last_read_at = GREATEST(COALESCE(reader.last_read_at, target.created_at), target.created_at)
      WHERE reader.conversation_id = ? AND reader.user_id = ?
    `, [target.id, conversationId, userId]);
    const unreadCount = await manager.getRepository(Message).createQueryBuilder('m')
      .innerJoin(ConversationMember, 'reader', 'reader.conversation_id = m.conversation_id AND reader.user_id = :userId', { userId })
      .where('m.conversation_id = :conversationId AND m.sender_id != :userId AND m.created_at > reader.last_read_at', { conversationId, userId })
      .andWhere("m.content_type != 'SYSTEM'")
      .getCount();
    await manager.getRepository(ConversationSummary).update({ userId, conversationId }, { unreadCount });
    const updatedMember = await members.findOneByOrFail({ conversationId, userId });
    return { messageId: target.id, readAt: updatedMember.lastReadAt!.getTime(), unreadCount };
  });
  await cacheDeletePattern(`convlist:${userId}:*`);
  return result;
}

export async function pinConversation(
  userId: string,
  conversationId: string
) {
  await checkMembership(userId, conversationId);

  const existing = await pinnedRepo().findOneBy({ userId, conversationId });
  if (existing) {
    throw new Error('Conversation is already pinned');
  }

  await pinnedRepo().save(pinnedRepo().create({
    userId,
    conversationId,
    pinnedAt: new Date(),
  }));

  invalidateConversationListCache([userId]);

  return { message: 'Conversation pinned' };
}

export async function unpinConversation(
  userId: string,
  conversationId: string
) {
  await checkMembership(userId, conversationId);

  const existing = await pinnedRepo().findOneBy({ userId, conversationId });
  if (!existing) {
    throw new Error('Conversation is not pinned');
  }

  await pinnedRepo().delete({ userId, conversationId });

  invalidateConversationListCache([userId]);

  return { message: 'Conversation unpinned' };
}

export async function updateGroupSettings(
  userId: string,
  conversationId: string,
  permissions?: ConversationPermissions,
  policies?: ConversationPolicies,
  features?: ConversationFeatures
) {
  // Trưởng nhóm và Phó nhóm đều có quyền chỉnh sửa cài đặt nhóm
  const actor = await checkAdminPermission(userId, conversationId);

  const existing = await settingsRepo().findOneBy({ conversationId });

  const updateData: any = {};
  if (permissions !== undefined) {
    updateData.permissions = { ...(existing?.permissions ?? {}), ...permissions };
  }
  if (policies !== undefined) {
    updateData.policies = { ...(existing?.policies ?? {}), ...policies };
  }
  if (features !== undefined) {
    updateData.features = { ...(existing?.features ?? {}), ...features };
  }

  if (existing) {
    await settingsRepo().update({ conversationId }, updateData);
  } else {
    await settingsRepo().save(settingsRepo().create({
      conversationId,
      ...updateData,
    }));
  }

  const updated = await settingsRepo().findOneBy({ conversationId });

  const actorName = (await fetchUserInfo(userId))?.displayName ?? userId;
  persistAndNotifySystemEvent(conversationId, userId, 'GROUP_SETTINGS_UPDATED', {
    updated_by_name: actorName,
    updated_by_id: userId,
    updated_by_role: actor.role,
  });

  return updated;
}

export async function disbandGroup(
  userId: string,
  conversationId: string
) {
  await checkOwnerPermission(userId, conversationId);

  const conversation = await conversationRepo().findOneBy({ id: conversationId });
  if (conversation?.type === 'DIRECT') {
    throw new Error('Cannot disband direct conversation');
  }

  const allMembers = await memberRepo().findBy({ conversationId });
  const allMemberIds = allMembers.map(m => m.userId);

  const disbandName = (await fetchUserInfo(userId))?.displayName ?? userId;

  persistAndNotifySystemEvent(
    conversationId,
    userId,
    'GROUP_DISBANDED',
    { disbanded_by_name: disbandName }
  );

  invalidateConversationListCache(allMemberIds);

  await memberRepo().delete({ conversationId });
  await conversationRepo().delete({ id: conversationId });

  return { message: 'Group disbanded successfully' };
}
