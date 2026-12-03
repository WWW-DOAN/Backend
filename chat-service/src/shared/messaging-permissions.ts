import { AppDataSource, Conversation, ConversationMember } from '../db';
import { isMessagingBlocked } from '../auth-client';

export async function ensureMessagingAllowed(userId: string, conversation: Conversation): Promise<void> {
  return ensureDirectInteractionAllowed(userId, conversation, 'gửi tin nhắn');
}

export async function ensureCallingAllowed(userId: string, conversation: Conversation): Promise<void> {
  return ensureDirectInteractionAllowed(userId, conversation, 'gọi điện');
}

async function ensureDirectInteractionAllowed(userId: string, conversation: Conversation, action: string): Promise<void> {
  if (conversation.type !== 'DIRECT') return;

  const members = await AppDataSource.getRepository(ConversationMember).find({
    where: { conversationId: conversation.id },
  });
  const peerIds = [...new Set(members.map(member => member.userId).filter(id => id !== userId))];
  let blocked: boolean[];
  try {
    blocked = await Promise.all(peerIds.map(peerId => isMessagingBlocked(userId, peerId)));
  } catch {
    throw Object.assign(new Error('Không thể kiểm tra trạng thái chặn. Vui lòng thử lại sau.'), {
      statusCode: 503, code: 'BLOCK_STATUS_UNAVAILABLE',
    });
  }
  if (blocked.some(Boolean)) {
    throw Object.assign(new Error(`Không thể ${action} khi một trong hai người đang chặn người còn lại.`), {
      statusCode: 403, code: 'USER_BLOCKED',
    });
  }
}
