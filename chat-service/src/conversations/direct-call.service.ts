import { v4 as uuid } from 'uuid';
import { AppDataSource, Conversation, ConversationCall, ConversationMember, ConversationSummary, Message } from '../db';
import { fetchUserInfo } from '../auth-client';
import { notifyCallStarted, notifyNewMessage } from '../notifier';
import { cacheDelete, cacheDeletePattern } from '../redis';
import { checkMembership } from './shared/conversation-context';
import { countUnreadMessages } from './shared/unread-messages';
import { ensureCallingAllowed } from '../shared/messaging-permissions';

const ringingTimeoutMs = 30_000;
const disconnectTimeoutMs = 20_000;

function answeredAt(call: ConversationCall) {
  return call.participants.find((p) => p.userId !== call.startedBy)?.joinedAt;
}

function expiryReason(call: ConversationCall, now = Date.now()) {
  if (!answeredAt(call) && now - call.startedAt.getTime() >= ringingTimeoutMs) return 'no_answer';
  if (call.participants.some((p) => !p.leftAt && now - new Date(p.lastSeenAt ?? p.joinedAt).getTime() >= disconnectTimeoutMs)) {
    return 'disconnected';
  }
  return null;
}

async function checkDirect(userId: string, conversationId: string) {
  await checkMembership(userId, conversationId);
  const conversation = await AppDataSource.getRepository(Conversation).findOneBy({ id: conversationId });
  if (conversation?.type !== 'DIRECT') throw new Error('Use group calls for group conversations');
  return conversation;
}

export async function ensureDirectCallAllowed(userId: string, conversationId: string) {
  const conversation = await checkDirect(userId, conversationId);
  await ensureCallingAllowed(userId, conversation);
}

async function finishCall(conversationId: string, callId: string, userId: string, reason: string, onlyExpired = false) {
  const result = await AppDataSource.transaction(async (manager) => {
    await manager.getRepository(Conversation).findOneOrFail({ where: { id: conversationId }, lock: { mode: 'pessimistic_write' } });
    const calls = manager.getRepository(ConversationCall);
    const call = await calls.findOne({ where: { id: callId, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!call) throw new Error('Call not found');
    if (call.status !== 'ONGOING' || (onlyExpired && !expiryReason(call))) return { call };
    const answer = answeredAt(call);
    call.status = reason === 'rejected' && !answer ? 'REJECTED' : answer ? 'ENDED' : 'MISSED';
    call.endedAt = new Date();
    call.endedBy = userId;
    call.endReason = reason;
    call.durationSeconds = answer ? Math.max(0, Math.floor((call.endedAt.getTime() - new Date(answer).getTime()) / 1000)) : 0;
    for (const p of call.participants) if (!p.leftAt) p.leftAt = call.endedAt;
    await calls.save(call);

    const content = call.status === 'MISSED' ? 'Cuộc gọi nhỡ'
      : call.status === 'REJECTED' ? 'Cuộc gọi bị từ chối'
        : call.type === 'VIDEO' ? 'Cuộc gọi video' : 'Cuộc gọi thoại';
    const message = await manager.getRepository(Message).save(manager.getRepository(Message).create({
      id: uuid(), conversationId, senderId: call.startedBy, contentType: 'CALL', content,
      type: 'system', messageType: 'system', systemEventType: 'CALL_LOG', createdAt: call.endedAt,
      metadata: {
        callId, callType: call.type, status: call.status, isGroup: false,
        callerId: call.startedBy, duration: call.durationSeconds, endReason: reason,
        startedAt: call.startedAt.toISOString(), answeredAt: answer ? new Date(answer).toISOString() : null,
        endedAt: call.endedAt.toISOString(), endedBy: userId,
      },
    }));
    const members = await manager.getRepository(ConversationMember).findBy({ conversationId });
    for (const member of members) {
      await manager.getRepository(ConversationMember).findOneOrFail({
        where: { conversationId, userId: member.userId }, lock: { mode: 'pessimistic_write' },
      });
      const unreadCount = await countUnreadMessages(manager, conversationId, member.userId);
      await manager.getRepository(ConversationSummary).upsert({
        userId: member.userId, conversationId, conversationType: 'DIRECT', unreadCount,
        lastMessageId: message.id, lastMessageAt: message.createdAt, lastMessagePreview: content, lastSenderId: call.startedBy,
      }, ['userId', 'conversationId']);
    }
    await manager.getRepository(Conversation).update(conversationId, { lastMessageId: message.id, lastMessageAt: message.createdAt });
    return { call, message, memberIds: members.map((m) => m.userId) };
  });
  if (result.message && result.memberIds) {
    const { call, message, memberIds } = result;
    await Promise.allSettled([
      cacheDelete(`msgs:${conversationId}`),
      ...memberIds.map((id) => cacheDeletePattern(`convlist:${id}:*`)),
    ]);
    const caller = await fetchUserInfo(call.startedBy).catch(() => null);
    const effects = await Promise.allSettled([
      notifyNewMessage({
        messageId: message.id, conversationId, senderId: call.startedBy, senderName: caller?.displayName ?? '',
        receiverIds: memberIds, content: message.content, contentType: 'CALL', createdAt: message.createdAt.toISOString(),
        metadata: message.metadata ?? undefined,
      }),
      notifyCallStarted({
        callId, conversationId, startedBy: userId, type: call.type,
        eventType: call.status === 'REJECTED' ? 'call_rejected' : 'call_ended',
        callerName: caller?.displayName ?? '', callerAvatarUrl: caller?.avatarUrl ?? null, memberIds,
      }),
    ]);
    for (const effect of effects) if (effect.status === 'rejected') console.warn('[DirectCall] Notification:', effect.reason);
  }
  return result.call;
}

export async function expireDirectCalls(conversationId?: string) {
  const query = AppDataSource.getRepository(ConversationCall).createQueryBuilder('call')
    .innerJoin(Conversation, 'conversation', "conversation.id = call.conversation_id AND conversation.type = 'DIRECT'")
    .where("call.status = 'ONGOING'");
  if (conversationId) query.andWhere('call.conversation_id = :conversationId', { conversationId });
  for (const call of await query.getMany()) {
    const reason = expiryReason(call);
    if (reason) await finishCall(call.conversationId, call.id, call.startedBy, reason, true);
  }
}

export function startDirectCallMonitor() {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    try { await expireDirectCalls(); }
    catch (error) { console.warn('[DirectCall] Expiry check:', error); }
    finally { running = false; }
  };
  void sweep();
  const timer = setInterval(() => { void sweep(); }, 2000);
  timer.unref();
  return () => clearInterval(timer);
}

export async function startCall(userId: string, conversationId: string, type: 'AUDIO' | 'VIDEO') {
  await ensureDirectCallAllowed(userId, conversationId);
  await expireDirectCalls(conversationId);
  const call = await AppDataSource.transaction(async (manager) => {
    await manager.getRepository(Conversation).findOneOrFail({ where: { id: conversationId }, lock: { mode: 'pessimistic_write' } });
    const repo = manager.getRepository(ConversationCall);
    if (await repo.findOneBy({ conversationId, status: 'ONGOING' })) throw new Error('There is already an active call in this conversation');
    const now = new Date();
    return repo.save(repo.create({
      id: uuid(), conversationId, startedBy: userId, type, status: 'ONGOING', startedAt: now,
      participants: [{ userId, joinedAt: now, lastSeenAt: now }],
    }));
  });
  const caller = await fetchUserInfo(userId).catch(() => null);
  await notifyCallStarted({
    callId: call.id, conversationId, startedBy: userId, type, callerName: caller?.displayName ?? userId,
    callerAvatarUrl: caller?.avatarUrl ?? null,
    memberIds: (await AppDataSource.getRepository(ConversationMember).findBy({ conversationId })).map((m) => m.userId),
  });
  return call;
}

export async function getDirectCall(userId: string, conversationId: string, callId: string) {
  await checkDirect(userId, conversationId);
  const call = await AppDataSource.getRepository(ConversationCall).findOneBy({ id: callId, conversationId });
  if (!call) throw new Error('Call not found');
  const reason = call.status === 'ONGOING' ? expiryReason(call) : null;
  return reason ? finishCall(conversationId, callId, call.startedBy, reason, true) : call;
}

export async function joinCall(userId: string, conversationId: string, callId: string) {
  await ensureDirectCallAllowed(userId, conversationId);
  const current = await getDirectCall(userId, conversationId, callId);
  if (current.status !== 'ONGOING') throw new Error('Call is no longer active');
  return AppDataSource.transaction(async (manager) => {
    const repo = manager.getRepository(ConversationCall);
    const call = await repo.findOne({ where: { id: callId, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!call || call.status !== 'ONGOING' || expiryReason(call)) throw new Error('Call is no longer active');
    if (!call.participants.some((p) => p.userId === userId)) {
      const now = new Date();
      call.participants.push({ userId, joinedAt: now, lastSeenAt: now });
      await repo.save(call);
    }
    return call;
  });
}

export async function heartbeatCall(userId: string, conversationId: string, callId: string) {
  try {
    await ensureDirectCallAllowed(userId, conversationId);
  } catch (error: any) {
    if (error.code !== 'USER_BLOCKED') throw error;
    const call = await finishCall(conversationId, callId, userId, 'blocked');
    return { callId: call.id, status: call.status };
  }
  return AppDataSource.transaction(async (manager) => {
    const repo = manager.getRepository(ConversationCall);
    const call = await repo.findOne({ where: { id: callId, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!call) throw new Error('Call not found');
    if (call.status === 'ONGOING') {
      const participant = call.participants.find((p) => p.userId === userId && !p.leftAt);
      if (!participant) throw new Error('Not a call participant');
      participant.lastSeenAt = new Date();
      await repo.save(call);
    }
    return { callId: call.id, status: call.status };
  });
}

export async function endCall(userId: string, conversationId: string, callId: string, reason = 'hangup') {
  await checkDirect(userId, conversationId);
  return finishCall(conversationId, callId, userId, reason);
}

export async function rejectCall(userId: string, conversationId: string, callId: string) {
  await checkDirect(userId, conversationId);
  return finishCall(conversationId, callId, userId, 'rejected');
}
