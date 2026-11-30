import type { EntityManager } from 'typeorm';
import { ConversationMember, Message } from '../../db';

export const UNREAD_MESSAGE_FILTER = `(m.content_type != 'SYSTEM' OR m.system_event_type IN ('POLL_VOTED', 'POLL_VOTE_CHANGED', 'POLL_VOTE_WITHDRAWN'))`;

export async function countUnreadMessages(manager: EntityManager, conversationId: string, userId: string) {
  return manager.getRepository(Message).createQueryBuilder('m')
    .innerJoin(ConversationMember, 'reader', 'reader.conversation_id = m.conversation_id AND reader.user_id = :userId', { userId })
    .where('m.conversation_id = :conversationId AND m.sender_id != :userId', { conversationId, userId })
    .andWhere('(reader.last_read_at IS NULL OR m.created_at > reader.last_read_at)')
    .andWhere(UNREAD_MESSAGE_FILTER)
    .getCount();
}
