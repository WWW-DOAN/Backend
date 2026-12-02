import { v4 as uuid } from 'uuid';
import { IsNull, LessThanOrEqual, QueryFailedError } from 'typeorm';
import { AppDataSource, Conversation, Message, ScheduledMessage, ScheduledMessageStatus } from '../db';
import { detectContentType } from '../messages/message.service';
import { MessagePermissionError, notifyChatMessage, requireMessagePermission } from './chat.service';

const repo = () => AppDataSource.getRepository(ScheduledMessage);
const BATCH_SIZE = 25;
const POLL_MS = 1000;

export class ScheduledMessageError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export async function scheduleMessage(
  senderId: string, conversationId: string, content: string, scheduledAt: Date, requestId?: string,
) {
  const trimmed = content.trim();
  if (!trimmed || trimmed.length > 4000) {
    throw new ScheduledMessageError(400, 'Content must contain 1–4000 characters');
  }
  const checkRequest = (existing: ScheduledMessage) => {
    if (existing.conversationId !== conversationId || existing.content !== trimmed ||
        existing.scheduledAt.getTime() !== scheduledAt.getTime()) {
      throw new ScheduledMessageError(409, 'Idempotency key already used for a different schedule');
    }
    return existing;
  };

  try {
    return await AppDataSource.transaction(async (manager) => {
      const repository = manager.getRepository(ScheduledMessage);
      if (requestId) {
        const existing = await repository.findOneBy({ senderId, requestId });
        if (existing) return checkRequest(existing);
      }
      await requireMessagePermission(senderId, conversationId, false, manager);
      if (!Number.isFinite(scheduledAt.getTime()) || scheduledAt.getTime() <= Date.now()) {
        throw new ScheduledMessageError(400, 'scheduledAt must be in the future');
      }
      return repository.save(repository.create({
        id: uuid(),
        senderId,
        conversationId,
        requestId: requestId ?? null,
        content: trimmed,
        scheduledAt,
        status: 'PENDING',
      }));
    });
  } catch (error) {
    if (!requestId || !(error instanceof QueryFailedError) || error.driverError.code !== 'ER_DUP_ENTRY') throw error;
    return AppDataSource.transaction(async (manager) => {
      const existing = await manager.findOneBy(ScheduledMessage, { senderId, requestId });
      if (!existing) throw error;
      return checkRequest(existing);
    });
  }
}

export async function listScheduledMessages(
  senderId: string, conversationId: string, status: ScheduledMessageStatus | undefined, offset: number, limit: number,
) {
  const rows = await repo().find({
    where: { senderId, conversationId, ...(status ? { status } : {}) },
    order: { scheduledAt: 'ASC', id: 'ASC' },
    skip: offset,
    take: limit + 1,
  });
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

export async function cancelScheduledMessage(senderId: string, conversationId: string, id: string) {
  return AppDataSource.transaction(async (manager) => {
    const repository = manager.getRepository(ScheduledMessage);
    const scheduled = await repository.findOne({
      where: { id, senderId, conversationId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!scheduled) throw new ScheduledMessageError(404, 'Scheduled message not found');
    if (scheduled.status === 'CANCELLED') return scheduled;
    if (scheduled.status !== 'PENDING') {
      throw new ScheduledMessageError(409, 'Only pending messages can be cancelled');
    }
    scheduled.status = 'CANCELLED';
    return repository.save(scheduled);
  });
}

export async function dispatchScheduledMessage(id: string) {
  await AppDataSource.transaction(async (manager) => {
    const repository = manager.getRepository(ScheduledMessage);
    const scheduled = await repository.findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!scheduled || scheduled.status !== 'PENDING' || scheduled.scheduledAt.getTime() > Date.now()) return;

    try {
      await requireMessagePermission(scheduled.senderId, scheduled.conversationId, false, manager);
    } catch (error) {
      if (!(error instanceof MessagePermissionError)) throw error;
      await repository.update(id, { status: 'FAILED', failureReason: error.message });
      return;
    }

    const sentAt = new Date();
    await manager.insert(Message, {
      id: scheduled.id,
      conversationId: scheduled.conversationId,
      senderId: scheduled.senderId,
      content: scheduled.content,
      contentType: detectContentType(scheduled.content, []),
      createdAt: sentAt,
    });
    await repository.update(id, { status: 'SENT', sentAt });
  });
}

async function notifyScheduledMessage(id: string) {
  return AppDataSource.transaction(async (manager) => {
    const repository = manager.getRepository(ScheduledMessage);
    const scheduled = await repository.findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!scheduled || scheduled.status !== 'SENT' || scheduled.notifiedAt) return true;

    const message = await manager.getRepository(Message).findOneBy({ id });
    const conversation = await manager.getRepository(Conversation).findOneBy({ id: scheduled.conversationId });
    if (message && !message.isDeleted && conversation) {
      if (!await notifyChatMessage(conversation, message, true)) return false;
    }
    await repository.update(id, { notifiedAt: new Date() });
    return true;
  });
}

export function startScheduledMessageWorker() {
  let inFlight: Promise<void> | null = null;

  const tick = async () => {
    const due = await repo().find({
      select: { id: true },
      where: { status: 'PENDING', scheduledAt: LessThanOrEqual(new Date()) },
      order: { scheduledAt: 'ASC', id: 'ASC' },
      take: BATCH_SIZE,
    });
    for (const { id } of due) {
      try {
        await dispatchScheduledMessage(id);
      } catch (error) {
        console.error('[Scheduled messages] Dispatch failed; will retry:', id, error);
      }
    }

    // A committed message still needs a notification after a restart or broker outage.
    const unpublished = await repo().find({
      select: { id: true },
      where: { status: 'SENT', notifiedAt: IsNull() },
      order: { scheduledAt: 'ASC', id: 'ASC' },
      take: BATCH_SIZE,
    });
    for (const { id } of unpublished) {
      if (!await notifyScheduledMessage(id)) break;
    }
  };

  const run = () => {
    if (inFlight) return;
    inFlight = tick()
      .catch(error => console.error('[Scheduled messages] Worker failed; will retry:', error))
      .finally(() => { inFlight = null; });
  };
  const timer = setInterval(run, POLL_MS);
  run();

  return async () => {
    clearInterval(timer);
    await inFlight;
  };
}
