import { v4 as uuid } from 'uuid';
import axios from 'axios';
import { AppDataSource, Conversation, ConversationCall, ConversationSettings } from '../db';
import { fetchUserInfo } from '../auth-client';
import { notifyCallStarted } from '../notifier';
import { checkMembership, memberRepo, persistAndNotifySystemEvent } from './shared/conversation-context';
import { config } from '../config';

const sfuUrl = () => process.env.SFU_SERVICE_URL || 'http://localhost:4000';
const joiningGraceMs = 60_000;

async function getRoomPresence(callId: string) {
  const checkedAt = Date.now();
  try {
    const { data } = await axios.get<{ peerIds: string[] }>(`${sfuUrl()}/internal/rooms/${callId}`, {
      headers: { 'x-internal-api-key': config.realtimeService.internalApiKey }, timeout: 3000,
    });
    if (!Array.isArray(data.peerIds)) return null;
    return { peerIds: new Set(data.peerIds), checkedAt };
  } catch {
    // An unavailable SFU is not evidence that connected participants have left.
    return null;
  }
}

function markDisconnectedParticipants(call: ConversationCall, presence: Awaited<ReturnType<typeof getRoomPresence>>) {
  let changed = false;
  if (presence) {
    for (const participant of call.participants) {
      if (!participant.leftAt && !presence.peerIds.has(participant.userId)
        && presence.checkedAt - new Date(participant.joinedAt).getTime() >= joiningGraceMs) {
        participant.leftAt = new Date(presence.checkedAt);
        changed = true;
      }
    }
  }
  return changed;
}

function finish(call: ConversationCall, userId: string, reason: string) {
  call.status = 'ENDED';
  call.endedAt = new Date();
  call.endedBy = userId;
  call.endReason = reason;
  call.durationSeconds = Math.max(0, Math.floor((call.endedAt.getTime() - call.startedAt.getTime()) / 1000));
  for (const participant of call.participants) {
    if (!participant.leftAt) participant.leftAt = call.endedAt;
  }
}

async function publishEnded(call: ConversationCall) {
  const caller = await fetchUserInfo(call.startedBy).catch(() => null);
  const results = await Promise.allSettled([
    persistAndNotifySystemEvent(call.conversationId, call.startedBy, 'CALL_LOG', {
      callId: call.id, callType: call.type, duration: call.durationSeconds,
      startedAt: call.startedAt.toISOString(), endedAt: call.endedAt!.toISOString(),
      endedBy: call.endedBy, callerName: caller?.displayName ?? call.startedBy,
    }),
    (async () => notifyCallStarted({
      callId: call.id, conversationId: call.conversationId, startedBy: call.endedBy!, type: call.type,
      eventType: 'call_ended', callerName: caller?.displayName ?? '', callerAvatarUrl: caller?.avatarUrl ?? null,
      memberIds: (await memberRepo().findBy({ conversationId: call.conversationId })).map((m) => m.userId),
    }))(),
    axios.post(`${sfuUrl()}/internal/rooms/${call.id}/close`, {}, {
      headers: { 'x-internal-api-key': config.realtimeService.internalApiKey }, timeout: 3000,
    }),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') console.warn('[GroupCall] End notification/cleanup:', result.reason);
  }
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

async function reconcileActiveGroupCall(conversationId: string) {
  const call = await AppDataSource.getRepository(ConversationCall).findOne({
    where: { conversationId, status: 'ONGOING' }, order: { startedAt: 'DESC' },
  });
  if (!call) return null;
  const presence = await getRoomPresence(call.id);
  const result = await AppDataSource.transaction(async (manager) => {
    const repo = manager.getRepository(ConversationCall);
    const current = await repo.findOne({ where: { id: call.id, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!current || current.status !== 'ONGOING') return null;
    const changed = markDisconnectedParticipants(current, presence);
    const ended = !current.participants.some((p) => !p.leftAt);
    if (ended) finish(current, current.startedBy, 'All participants left');
    if (changed || ended) await repo.save(current);
    return { call: current, ended };
  });
  if (result?.ended) await publishEnded(result.call);
  return result && !result.ended ? result.call : null;
}

export async function getActiveGroupCall(userId: string, conversationId: string) {
  await checkGroup(userId, conversationId);
  const call = await reconcileActiveGroupCall(conversationId);
  return call ? response(call, userId) : null;
}

export async function createGroupCall(userId: string, conversationId: string, type: 'AUDIO' | 'VIDEO') {
  const member = await checkGroup(userId, conversationId);
  const settings = await AppDataSource.getRepository(ConversationSettings).findOneBy({ conversationId });
  if (settings?.features?.calls === false || (member.role === 'MEMBER' && settings?.permissions?.canStartCall === false)) {
    throw new Error('You do not have permission to start calls');
  }
  await reconcileActiveGroupCall(conversationId);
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
  const presence = await getRoomPresence(callId);
  const { call, ended } = await AppDataSource.transaction(async (manager) => {
    const repo = manager.getRepository(ConversationCall);
    const call = await repo.findOne({ where: { id: callId, conversationId }, lock: { mode: 'pessimistic_write' } });
    if (!call) throw new Error('Call not found');
    const participant = call.participants.find((p) => p.userId === userId);
    if (participant && !participant.leftAt) participant.leftAt = new Date();
    if (call.status === 'ONGOING') markDisconnectedParticipants(call, presence);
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
