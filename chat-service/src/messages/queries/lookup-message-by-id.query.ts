import { fetchUserInfo } from '../../auth-client';
import { AppDataSource, ConversationMember } from '../../db';
import { messageRepo, toEpoch } from '../shared/message-context';

export async function lookupMessageById(userId: string, messageId: string) {
  const message = await messageRepo().findOneBy({ id: messageId });
  if (!message) return null;

  const member = await AppDataSource.getRepository(ConversationMember)
    .findOneBy({ userId, conversationId: message.conversationId });
  if (!member) throw new Error('You are not a member of this conversation');

  let senderName = 'Nguoi dung';
  try {
    const senderInfo = await fetchUserInfo(message.senderId);
    if (senderInfo) senderName = senderInfo.displayName;
  } catch (err) {
    console.warn('[lookupMessageById] senderName lookup failed:', err);
  }

  return {
    ...message,
    messageId: message.id,
    body: message.content,
    senderName,
    createdAt: toEpoch(message.createdAt),
  };
}
