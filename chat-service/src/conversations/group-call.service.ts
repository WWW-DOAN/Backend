import { v4 as uuid } from 'uuid';
import axios from 'axios';
import { AppDataSource, Conversation, ConversationCall, ConversationSettings } from '../db';
import { fetchUserInfo } from '../auth-client';
import { notifyCallStarted } from '../notifier';
import { checkMembership, memberRepo, persistAndNotifySystemEvent } from './shared/conversation-context';
import { config } from '../config';

function finish(call: ConversationCall, userId: string, reason: string) {
  call.status = 'ENDED';
  call.endedAt = new Date();
  call.endedBy = userId;
  call.endReason = reason;
  call.durationSeconds = Math.max(0, Math.floor((call.endedAt.getTime() - call.startedAt.getTime()) / 1000));
}

async function publishEnded(call: ConversationCall) {
  const caller = await fetchUserInfo(call.startedBy);
  await persistAndNotifySystemEvent(call.conversationId, call.startedBy, 'CALL_LOG', {
    callId: call.id, callType: call.type, duration: call.durationSeconds,
    startedAt: call.startedAt.toISOString(), endedAt: call.endedAt!.toISOString(),
    endedBy: call.endedBy, callerName: caller?.displayName ?? call.startedBy,
  });
  await notifyCallStarted({
    callId: call.id, conversationId: call.conversationId, startedBy: call.endedBy!, type: call.type,
    eventType: 'call_ended', callerName: caller?.displayName ?? '', callerAvatarUrl: caller?.avatarUrl ?? null,
    memberIds: (await memberRepo().findBy({ conversationId: call.conversationId })).map((m) => m.userId),
  });
  await axios.post(`${process.env.SFU_SERVICE_URL || 'http://localhost:4000'}/internal/rooms/${call.id}/close`, {}, {
    headers: { 'x-internal-api-key': config.realtimeService.internalApiKey }, timeout: 3000,
  }).catch((error) => console.warn('[GroupCall] SFU room cleanup:', error.message));
}

function response(call: ConversationCall, userId: string) {
  return {
    session: { ...call, status: call.status === 'ONGOING' ? 'ACTIVE' : call.status, sfuRoomId: call.id, hostId: call.startedBy },
    participants: call.participants,
    participant: call.participants.find((p) => p.userId === userId && !p.leftAt) ?? null,
  };
}

async function checkGroup(userId: string, conversationId: string) {
  const member = await checkMembership(userId, conversationId);
  const conversation = await AppDataSource.getRepository(Conversation).findOneBy({ id: conversationId });
  if (conversation?.type !== 'GROUP') throw new Error('Group calls require a group conversation');
  return member;
}

export async function getActiveGroupCall(userId: string, conversationId: string) {
  await checkGroup(userId, conversationId);
  const call = await AppDataSource.getRepository(ConversationCall).findOne({
    where: { conversationId, status: 'ONGOING' }, order: { startedAt: 'DESC' },
  });
  return call ? response(call, userId) : null;
}

export async function createGroupCall(userId: string, conversationId: string, type: 'AUDIO' | 'VIDEO') {
  const member = await checkGroup(userId, conversationId);
  const settings = await AppDataSource.getRepository(ConversationSettings).findOneBy({ conversationId });
  if (settings?.features?.calls === false || (member.role === 'MEMBER' && settings?.permissions?.canStartCall === false)) {
    throw new Error('You do not have permission to start calls');
  }
  const { call, created } = await AppDataSource.transaction(async (manager) => {
    await manager.getRepository(Conversation).findOneOrFail({ where: { id: conversationId }, lock: { mode: 'pessimistic_write' } });
    const repo = manager.getRepository(ConversationCall);
    const existing = await repo.findOneBy({ conversationId, status: 'ONGOING' });
    if (existing) return { call: existing, created: false };
    const now = new Date();
    const call = await repo.save(repo.create({
      id: uuid(), conversationId, startedBy: userId, type, status: 'ONGOING',
      startedAt: now, participants: [{ userId, joinedAt: now }],
    }));
    return { call, created: true };
  });
  if (!created) return joinGroupCall(userId, conversationId, call.id);
  const caller = await fetchUserInfo(userId);
  await notifyCallStarted({
    callId: call.id, conversationId, startedBy: userId, type, eventType: 'incoming_group_call',
    callerName: caller?.displayName ?? userId, callerAvatarUrl: caller?.avatarUrl ?? null,
    memberIds: (await memberRepo().findBy({ conversationId })).map((m) => m.userId),
  });
  return response(call, userId);
}

export async function joinGroupCall(userId: string, conversationId: string, callId: string) {
  await checkGroup(userId, conversationId);
  return AppDataSource.transaction(async (manager) => {
    const repo = manager.getRepository(ConversationCall);
    const call = await repo.findOne({ where: { id: callId, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!call || call.status !== 'ONGOING') throw new Error('Call is no longer active');
    const participant = call.participants.find((p) => p.userId === userId);
    if (participant) { participant.leftAt = undefined; participant.joinedAt = new Date(); }
    else call.participants.push({ userId, joinedAt: new Date() });
    await repo.save(call);
    return response(call, userId);
  });
}

export async function leaveGroupCall(userId: string, conversationId: string, callId: string) {
  await checkGroup(userId, conversationId);
  const { call, ended } = await AppDataSource.transaction(async (manager) => {
    const repo = manager.getRepository(ConversationCall);
    const call = await repo.findOne({ where: { id: callId, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!call) throw new Error('Call not found');
    const participant = call.participants.find((p) => p.userId === userId);
    if (participant && !participant.leftAt) participant.leftAt = new Date();
    const ended = call.status === 'ONGOING' && !call.participants.some((p) => !p.leftAt);
    if (ended) finish(call, userId, 'All participants left');
    await repo.save(call);
    return { call, ended };
  });
  if (ended) await publishEnded(call);
  return response(call, userId);
}

export async function endGroupCall(userId: string, conversationId: string, callId: string) {
  const member = await checkGroup(userId, conversationId);
  const ended = await AppDataSource.transaction(async (manager) => {
    const repo = manager.getRepository(ConversationCall);
    const call = await repo.findOne({ where: { id: callId, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!call) throw new Error('Call not found');
    if (call.startedBy !== userId && member.role === 'MEMBER') throw new Error('Only the host or an admin can end the group call');
    if (call.status !== 'ONGOING') return null;
    finish(call, userId, 'Ended by host');
    await repo.save(call);
    return call;
  });
  if (ended) await publishEnded(ended);
  return { success: true };
}
