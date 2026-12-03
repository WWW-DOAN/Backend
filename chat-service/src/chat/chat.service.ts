import { v4 as uuid } from 'uuid';
import type { EntityManager } from 'typeorm';
import axios from 'axios';
import { AppDataSource, Conversation, ConversationMember, ConversationSettings, Message, User } from '../db';
import { publishNewMessage } from '../rabbitmq';
import { getRedisClient } from '../redis';
import { config } from '../config';
import { SYSTEM_ZAI_BOT_ID } from '../events/user-sync';
import { ensureMessagingAllowed } from '../shared/messaging-permissions';

const conversationRepo = () => AppDataSource.getRepository(Conversation);
const memberRepo = () => AppDataSource.getRepository(ConversationMember);
const messageRepo = () => AppDataSource.getRepository(Message);
const userRepo = () => AppDataSource.getRepository(User);

const IDEMPOTENCY_TTL = 300;

async function checkIdempotency(clientMessageId: string): Promise<boolean> {
  const redis = getRedisClient();
  if (!redis?.isOpen) return false;
  try {
    const key = `idempotent:msg:${clientMessageId}`;
    const set = await redis.setNX(key, '1');
    if (set) {
      await redis.expire(key, IDEMPOTENCY_TTL);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function getConversationMessages(
  userId: string,
  conversationId: string,
  limit = 50,
  before?: string
) {
  const conversation = await conversationRepo().findOneBy({ id: conversationId });
  if (!conversation) throw new Error('Conversation not found');

  const isMember = await memberRepo().findOneBy({ conversationId, userId });
  if (!isMember) throw new Error('You are not a member of this conversation');
  
  const qb = messageRepo()
    .createQueryBuilder('m')
    .where('m.conversation_id = :conversationId', { conversationId })
    .orderBy('m.created_at', 'DESC')
    .addOrderBy('m.id', 'DESC')
    .limit(limit);
  
  if (before) {
    qb.andWhere('m.created_at < :before', { before: new Date(before) });
  }
  
  const messages = await qb.getMany();
  
  // Get unique sender IDs from messages
  const senderIds = [...new Set(messages.map(msg => msg.senderId))];
  const usersMap = new Map<string, any>();
  
  if (senderIds.length > 0) {
    const users = await userRepo()
      .createQueryBuilder('u')
      .where('u.id IN (:...ids)', { ids: senderIds })
      .getMany();
    
    users.forEach(user => {
      usersMap.set(user.id, {
        id: user.id,
        displayName: user.displayName,
        username: user.username,
        avatarUrl: user.avatarUrl,
      });
    });
  }
  
  // Parse attachments from JSON column on each message
  messages.forEach(msg => {
    const isDeleted = msg.isDeleted || false;
    const rawAtts = msg.attachments;
    if (isDeleted) {
      (msg as any).attachments = [];
      (msg as any).content = '';
    } else if (Array.isArray(rawAtts)) {
      (msg as any).attachments = rawAtts;
    } else if (typeof rawAtts === 'string') {
      try { (msg as any).attachments = JSON.parse(rawAtts); } catch { (msg as any).attachments = []; }
    } else {
      (msg as any).attachments = [];
    }
    if (msg.senderId === SYSTEM_ZAI_BOT_ID) {
      (msg as any).sender = {
        id: SYSTEM_ZAI_BOT_ID,
        displayName: 'ZAi',
        username: 'zai',
        avatarUrl: 'https://res.cloudinary.com/dokskn4kz/image/upload/v1794724426/zalo-chat/zai_bot_avatar.png',
        isBot: true,
      };
    } else {
      (msg as any).sender = usersMap.get(msg.senderId) || null;
    }
  });
  
  return messages.reverse();
}

export class MessagePermissionError extends Error {}

export async function requireMessagePermission(
  userId: string,
  conversationId: string,
  hasAttachments: boolean,
  manager: EntityManager = AppDataSource.manager,
) {
  const conversation = await manager.getRepository(Conversation).findOneBy({ id: conversationId });
  if (!conversation) throw new MessagePermissionError('Conversation not found');
  const member = await manager.getRepository(ConversationMember).findOneBy({ conversationId, userId });
  if (!member) throw new MessagePermissionError('You are not a member of this conversation');

  try {
    await ensureMessagingAllowed(userId, conversation);
  } catch (error: any) {
    if (error.code !== 'USER_BLOCKED') throw error;
    throw Object.assign(new MessagePermissionError(error.message), {
      statusCode: error.statusCode, code: error.code,
    });
  }

  if (conversation.type === 'GROUP' && member.role !== 'OWNER' && member.role !== 'ADMIN') {
    const settings = await manager.getRepository(ConversationSettings).findOneBy({ conversationId });
    if (settings?.permissions?.canSendMessage === false) {
      throw new MessagePermissionError('Chỉ Trưởng nhóm và Phó nhóm mới có quyền gửi tin nhắn trong nhóm này');
    }
    if (hasAttachments && settings?.permissions?.canSendMedia === false) {
      throw new MessagePermissionError('Chỉ Trưởng nhóm và Phó nhóm mới có quyền gửi hình ảnh, video, tập tin trong nhóm này');
    }
  }
  return conversation;
}

export function notifyChatMessage(conversation: Conversation, message: Message, confirmed = false) {
  return publishNewMessage({
    messageId: message.id,
    conversationId: conversation.id,
    senderId: message.senderId,
    senderName: '',
    content: message.content,
    contentType: message.contentType,
    createdAt: message.createdAt.toISOString(),
    attachments: message.attachments ?? [],
    receiverIds: [],
    allMemberIds: [],
    conversationType: conversation.type,
    conversationTitle: conversation.title,
    conversationAvatar: conversation.avatarUrl,
    replyToId: message.replyToId || null,
  }, confirmed);
}

export async function sendMessage(
  userId: string,
  conversationId: string,
  content: string,
  contentType = 'TEXT',
  attachments: any[] = [],
  replyToId?: string | null,
  clientMessageId?: string | null
) {
  const conversation = await requireMessagePermission(userId, conversationId, (attachments?.length ?? 0) > 0);

  if (clientMessageId) {
    const isDuplicate = await checkIdempotency(clientMessageId);
    if (isDuplicate) {
      const existing = await messageRepo().findOneBy({ id: clientMessageId });
      if (existing) return existing;
    }
  }

  const trimmedContent = content.trim();
  if (!trimmedContent && (!attachments || attachments.length === 0)) {
    throw new Error('Message must contain content or at least one attachment');
  }
  
  const normalizedAttachments = (attachments || []).map((att) => {
    const contentType = att.contentType || att.content_type || '';
    const inferredType = att.type || 
      (contentType.startsWith('image/') ? 'image' : 
       contentType.startsWith('video/') ? 'video' : 
       contentType.startsWith('audio/') ? 'audio' : 'document');
    
    return {
      key: att.key || att.publicId || '',
      url: att.url || '',
      type: inferredType,
      name: att.name || att.fileName || att.originalName || 'file',
      size: att.size || 0,
      contentType,
      thumbnailUrl: att.thumbnailUrl || att.thumbnail_key || null,
      publicId: att.publicId || att.key || null,
      resourceType: att.resourceType || null,
    };
  });

  const hasMedia = normalizedAttachments.some(a => a.type === 'image' || a.type === 'video');
  const hasFiles = normalizedAttachments.some(a => a.type === 'document' || a.type === 'file' || a.type === 'audio');
  let detectedContentType = 'TEXT';
  if (!trimmedContent && normalizedAttachments.length > 0) {
    if (hasMedia && hasFiles) detectedContentType = 'MIXED';
    else if (hasMedia) detectedContentType = 'MEDIA';
    else if (hasFiles) detectedContentType = 'FILE';
    else detectedContentType = 'MEDIA';
  } else if (trimmedContent && normalizedAttachments.length > 0) {
    detectedContentType = 'MIXED';
  } else {
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    if (urlRegex.test(trimmedContent)) detectedContentType = 'LINK';
  }
  
  const message = messageRepo().create({
    id: uuid(),
    conversationId,
    senderId: userId,
    contentType: detectedContentType,
    content: trimmedContent,
    replyToId: replyToId || undefined,
    attachments: normalizedAttachments.length > 0 ? normalizedAttachments : undefined,
  });
  await messageRepo().save(message);
  console.log(`[sendMessage] saved message ${message.id}, contentType=${detectedContentType}, attachments=${normalizedAttachments.length}`);

  // Publish event → consumer handles summary update + Redis cache + realtime notification
  void notifyChatMessage(conversation, message);

  // Check if message summons ZAi (@ZAi / @Zai / @zai)
  if (/@zai\b/i.test(trimmedContent)) {
    handleGroupAiMention(conversation, userId, message).catch((err) => {
      console.error('[handleGroupAiMention] Uncaught error:', err);
    });
  }

  return message;
}

async function sendTypingIndicator(conversationId: string, typing: boolean): Promise<void> {
  try {
    if (!config.realtimeService.url) return;
    await axios.post(
      `${config.realtimeService.url}/api/v1/internal/typing/notify`,
      {
        conversation_id: conversationId,
        user_id: SYSTEM_ZAI_BOT_ID,
        display_name: 'ZAi',
        typing,
      },
      {
        headers: config.realtimeService.internalApiKey
          ? { 'x-internal-api-key': config.realtimeService.internalApiKey }
          : {},
        timeout: 3000,
      }
    );
  } catch (err: any) {
    // Non-critical, ignore typing broadcast failures
  }
}

export async function handleGroupAiMention(
  conversation: Conversation,
  senderUserId: string,
  userMessage: Message
): Promise<void> {
  const conversationId = conversation.id;
  console.log(`[ZAi Group] Triggered in conversation ${conversationId} by user ${senderUserId}`);

  // 1. Send typing indicator "ZAi đang suy nghĩ..."
  await sendTypingIndicator(conversationId, true);

  try {
    // 2. Resolve sender display name
    const sender = await userRepo().findOneBy({ id: senderUserId });
    const senderName = sender?.displayName || sender?.username || 'Thành viên';

    // 3. Fetch recent 40 messages for context
    const recentDbMessages = await messageRepo()
      .createQueryBuilder('m')
      .where('m.conversation_id = :conversationId', { conversationId })
      .andWhere('m.is_deleted = :isDeleted', { isDeleted: false })
      .orderBy('m.created_at', 'DESC')
      .limit(40)
      .getMany();

    // Reverse to chronological order (oldest to newest)
    recentDbMessages.reverse();

    // Get unique sender IDs to attach display names
    const senderIds = [...new Set(recentDbMessages.map((m) => m.senderId))];
    const userNamesMap = new Map<string, string>();
    if (senderIds.length > 0) {
      const users = await userRepo()
        .createQueryBuilder('u')
        .where('u.id IN (:...ids)', { ids: senderIds })
        .getMany();
      users.forEach((u) => userNamesMap.set(u.id, u.displayName || u.username));
    }

    const contextMessages = recentDbMessages.map((m) => {
      let content = m.content;
      if (!content && m.attachments && m.attachments.length > 0) {
        content = `[Tệp đính kèm / hình ảnh: ${m.attachments.map((a: any) => a.name || a.type).join(', ')}]`;
      }
      return {
        senderName:
          m.senderId === SYSTEM_ZAI_BOT_ID
            ? 'ZAi'
            : userNamesMap.get(m.senderId) || 'Thành viên',
        content: content || '',
        createdAt: m.createdAt
          ? new Date(m.createdAt).toLocaleTimeString('vi-VN', {
              hour: '2-digit',
              minute: '2-digit',
            })
          : '',
      };
    });

    // 4. Call ai-chatbot-service
    const chatbotUrl = config.chatbotService?.url || 'http://ai-chatbot-service:3005';
    const aiRes = await axios.post<{
      success: boolean;
      data: { reply: string; actionType: string };
    }>(
      `${chatbotUrl}/chatbot/group-assistant`,
      {
        conversationId,
        senderId: senderUserId,
        senderName,
        prompt: userMessage.content,
        recentMessages: contextMessages,
      },
      { timeout: 70000 }
    );

    const botReply =
      aiRes.data?.data?.reply ||
      'ZAi đã nhận được yêu cầu nhưng chưa tạo được câu trả lời.';
    const actionType = aiRes.data?.data?.actionType || 'ANSWER';

    // 5. Create and persist bot message
    const botMessage = messageRepo().create({
      id: uuid(),
      conversationId,
      senderId: SYSTEM_ZAI_BOT_ID,
      contentType: 'TEXT',
      content: botReply,
      replyToId: userMessage.id, // Direct reply to user's question
      type: 'bot',
      messageType: 'BOT',
      metadata: {
        isBot: true,
        botName: 'ZAi',
        botType: 'ASSISTANT',
        actionType,
      },
    });
    await messageRepo().save(botMessage);

    // 6. Publish event so consumer updates summaries, cache, and realtime socket
    const convMembers = await memberRepo().find({ where: { conversationId } });
    const allMemberIds = convMembers.map((m) => m.userId);
    const receiverIds = allMemberIds.filter((id) => id !== SYSTEM_ZAI_BOT_ID);

    publishNewMessage({
      messageId: botMessage.id,
      conversationId,
      senderId: SYSTEM_ZAI_BOT_ID,
      senderName: 'ZAi',
      content: botMessage.content,
      contentType: botMessage.contentType,
      createdAt: botMessage.createdAt.toISOString(),
      attachments: [],
      receiverIds,
      allMemberIds,
      conversationType: conversation.type,
      conversationTitle: conversation.title,
      conversationAvatar: conversation.avatarUrl,
      replyToId: userMessage.id,
    });

    console.log(`[ZAi Group] Responded to message ${userMessage.id} in ${conversationId}`);
  } catch (error: any) {
    console.error('[ZAi Group] Error processing mention:', error.message);
  } finally {
    // 7. Stop typing indicator
    await sendTypingIndicator(conversationId, false);
  }
}

// Media Upload Service
export async function uploadMedia(userId: string, file: Express.Multer.File) {
  try {
    const fs = await import('fs');
    const path = await import('path');
    const uploadsDir = path.join(process.cwd(), 'uploads');
    if (!fs.existsSync(uploadsDir)) {
      fs.mkdirSync(uploadsDir, { recursive: true });
    }

    const safeName = file.originalname ? file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_') : 'file';
    const filename = `${uuid()}-${safeName}`;
    const filePath = path.join(uploadsDir, filename);

    if (file.buffer) {
      await fs.promises.writeFile(filePath, file.buffer);
    }

    const publicBaseUrl = process.env.PUBLIC_API_URL || 'http://localhost:4321';
    const url = `${publicBaseUrl}/api/uploads/${filename}`;

    return {
      id: uuid(),
      key: `uploads/${filename}`,
      url,
      originalName: file.originalname || 'file',
      mimeType: file.mimetype || 'application/octet-stream',
      size: file.size || 0,
    };
  } catch (error: any) {
    throw new Error(`Upload failed: ${error.message}`);
  }
}
