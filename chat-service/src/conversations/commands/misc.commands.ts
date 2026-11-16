import { fetchUserInfo } from '../../auth-client';
import { ConversationFeatures, ConversationPermissions, ConversationPolicies } from '../../db';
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
  conversationId: string
) {
  await checkMembership(userId, conversationId);

  await memberRepo().update({ conversationId, userId }, {
    lastReadAt: new Date(),
  });

  await summaryRepo().update({ userId, conversationId }, { unreadCount: 0 });

  cacheDeletePattern(`convlist:${userId}:*`);

  return { message: 'Conversation marked as read' };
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
