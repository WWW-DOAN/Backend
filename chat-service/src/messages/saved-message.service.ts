import { In } from 'typeorm';
import { v4 as uuid } from 'uuid';
import {
  AppDataSource,
  Conversation,
  ConversationMember,
  Message,
  SavedMessage,
} from '../db';
import { fetchUsersInfo } from '../auth-client';
import {
  detectContentType,
  normalizeAttachment,
  parseAttachments,
} from './message.service';

const savedRepo = () => AppDataSource.getRepository(SavedMessage);
const messageRepo = () => AppDataSource.getRepository(Message);
const memberRepo = () => AppDataSource.getRepository(ConversationMember);
const conversationRepo = () => AppDataSource.getRepository(Conversation);

function toEpoch(value: Date | string | number) {
  return new Date(value).getTime();
}

async function ensureMember(userId: string, conversationId: string) {
  const member = await memberRepo().findOneBy({ userId, conversationId });
  if (!member) {
    throw new Error('You are not a member of this conversation');
  }
  return member;
}

function normalizeMessage(message: Message, senderName: string) {
  const isDeleted = message.isDeleted || false;
  const attachments = isDeleted
    ? []
    : parseAttachments(message.attachments).map(normalizeAttachment).filter(Boolean);

  return {
    ...message,
    messageId: message.id,
    body: isDeleted ? '' : message.content,
    contentType: detectContentType(isDeleted ? '' : message.content, attachments),
    attachments,
    senderName,
    createdAt: toEpoch(message.createdAt),
    isDeleted,
    deletedAt: message.deletedAt ? toEpoch(message.deletedAt) : null,
    replyToMessageId: message.replyToId || null,
    replyTo: null,
  };
}

export async function saveMessage(userId: string, messageId: string) {
  const message = await messageRepo().findOneBy({ id: messageId });
  if (!message) throw new Error('Message not found');

  // Chỉ được lưu tin nhắn trong cuộc trò chuyện mà mình là thành viên.
  await ensureMember(userId, message.conversationId);

  const existing = await savedRepo().findOneBy({ userId, messageId });
  if (existing) {
    return {
      id: existing.id,
      messageId: existing.messageId,
      conversationId: existing.conversationId,
      savedAt: toEpoch(existing.savedAt),
      duplicated: true,
    };
  }

  const saved = savedRepo().create({
    id: uuid(),
    userId,
    messageId,
    conversationId: message.conversationId,
  });

  try {
    const stored = await savedRepo().save(saved);
    return {
      id: stored.id,
      messageId: stored.messageId,
      conversationId: stored.conversationId,
      savedAt: toEpoch(stored.savedAt),
      duplicated: false,
    };
  } catch (error: any) {
    // Hai request đồng thời có thể cùng vượt qua bước kiểm tra existing.
    // Unique index (user_id, message_id) đảm bảo chỉ một bản ghi được tạo.
    if (error?.code === 'ER_DUP_ENTRY' || error?.errno === 1062) {
      const duplicate = await savedRepo().findOneBy({ userId, messageId });
      if (duplicate) {
        return {
          id: duplicate.id,
          messageId: duplicate.messageId,
          conversationId: duplicate.conversationId,
          savedAt: toEpoch(duplicate.savedAt),
          duplicated: true,
        };
      }
    }
    throw error;
  }
}

export async function unsaveMessage(userId: string, messageId: string) {
  const result = await savedRepo().delete({ userId, messageId });
  return {
    messageId,
    removed: (result.affected ?? 0) > 0,
  };
}

export async function getSavedStatus(userId: string, messageId: string) {
  const saved = await savedRepo().findOneBy({ userId, messageId });
  return {
    messageId,
    saved: Boolean(saved),
    savedAt: saved ? toEpoch(saved.savedAt) : null,
  };
}

export async function listSavedMessages(
  userId: string,
  cursor?: string,
  limit: number = 20
) {
  const safeLimit = Math.max(1, Math.min(limit, 100));

  const qb = savedRepo()
    .createQueryBuilder('s')
    .where('s.user_id = :userId', { userId })
    .orderBy('s.saved_at', 'DESC')
    .addOrderBy('s.id', 'DESC')
    .limit(safeLimit + 1);

  if (cursor) {
    const cursorDate = /^\d+$/.test(cursor) ? new Date(Number(cursor)) : new Date(cursor);
    if (Number.isNaN(cursorDate.getTime())) {
      throw new Error('Invalid cursor');
    }
    qb.andWhere('s.saved_at < :cursorDate', { cursorDate });
  }

  const rows = await qb.getMany();
  const hasMore = rows.length > safeLimit;
  const savedRows = hasMore ? rows.slice(0, safeLimit) : rows;

  const messageIds = [...new Set(savedRows.map((row) => row.messageId))];
  const messages = messageIds.length
    ? await messageRepo().find({ where: { id: In(messageIds) } })
    : [];
  const messageMap = new Map(messages.map((message) => [message.id, message]));

  const senderIds = [...new Set(messages.map((message) => message.senderId))];
  const senderNames = new Map<string, string>();
  if (senderIds.length > 0) {
    try {
      const users = await fetchUsersInfo(senderIds);
      users.forEach((user, id) => senderNames.set(id, user.displayName));
    } catch (error) {
      console.warn('[listSavedMessages] senderName lookup failed:', error);
    }
  }

  const conversationIds = [...new Set(savedRows.map((row) => row.conversationId))];
  const conversations = conversationIds.length
    ? await conversationRepo().find({ where: { id: In(conversationIds) } })
    : [];
  const conversationMap = new Map(conversations.map((conversation) => [conversation.id, conversation]));

  const items = savedRows.map((row) => {
    const message = messageMap.get(row.messageId);
    const conversation = conversationMap.get(row.conversationId);

    return {
      id: row.id,
      messageId: row.messageId,
      conversationId: row.conversationId,
      savedAt: toEpoch(row.savedAt),
      conversation: conversation
        ? {
            id: conversation.id,
            type: conversation.type,
            title: conversation.title ?? null,
            avatarUrl: conversation.avatarUrl ?? null,
          }
        : null,
      message: message
        ? normalizeMessage(message, senderNames.get(message.senderId) || 'Người dùng')
        : null,
      available: Boolean(message),
    };
  });

  const total = await savedRepo().countBy({ userId });

  return {
    items,
    nextCursor:
      hasMore && savedRows.length > 0
        ? new Date(savedRows[savedRows.length - 1].savedAt).toISOString()
        : null,
    hasMore,
    total,
  };
}
