import 'reflect-metadata';
import path from 'path';
import fs from 'fs';
import express from 'express';
import cors from 'cors';
import crypto from 'crypto';
import { AppDataSource, ConversationCall, ConversationMember, ensureDatabase } from './db';
import { leaveGroupCall } from './conversations/group-call.service';
import { startDirectCallMonitor, ensureDirectCallAllowed } from './conversations/direct-call.service';
import { startScheduledMessageWorker } from './chat/scheduled-message.service';
import { config } from './config';
import { connectRabbitMQ, closeRabbitMQ, getRabbitMQStatus } from './rabbitmq';
import { connectRedis, closeRedis, getRedisStatus } from './redis';
import { startEventConsumer } from './events/consumer';
import { syncAllUsers } from './events/user-sync';
import chatRouter from './chat/chat.router';
import messageRouter from './messages/message.router';
import savedMessageRouter from './messages/saved-message.router';
import cloudRouter from './cloud/cloud.router';

const app = express();
let stopDirectCallMonitor: (() => void) | undefined;
let stopScheduledMessageWorker: (() => Promise<void>) | undefined;
app.use(cors(), express.json());

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function hasValidInternalKey(req: express.Request): boolean {
  const expected = config.internalApiKey;
  const provided = req.headers['x-internal-api-key'];
  return Boolean(expected) && typeof provided === 'string' && safeEqual(provided, expected);
}

app.use('/internal', (req, res, next) => {
  if (!hasValidInternalKey(req)) { res.sendStatus(401); return; }
  next();
});

/**
 * Nội bộ: kiểm tra user có phải thành viên conversation không.
 * Dùng bởi realtime-service trước khi cho SUBSCRIBE/SEND vào /topic/conv.*
 */
app.get('/internal/conversations/:conversationId/members/:userId', async (req, res) => {
  try {
    const member = await AppDataSource.getRepository(ConversationMember).findOneBy({
      conversationId: req.params.conversationId,
      userId: req.params.userId,
    });
    if (!member) { res.sendStatus(403); return; }
    res.json({ member: true, role: member.role });
  } catch {
    res.status(503).json({ message: 'Membership check is temporarily unavailable' });
  }
});
app.get('/internal/conversations/:conversationId/calls/access/:userId', async (req, res) => {
  try {
    await ensureDirectCallAllowed(req.params.userId, req.params.conversationId);
    res.json({ allowed: true });
  } catch (error: any) {
    res.status(error.statusCode || 403).json({ message: error.message, code: error.code });
  }
});
app.get('/internal/group-calls/:callId/access', async (req, res) => {
  try {
  const userId = String(req.query.userId || '');
  const call = await AppDataSource.getRepository(ConversationCall).findOneBy({ id: req.params.callId, status: 'ONGOING' });
  const member = call && await AppDataSource.getRepository(ConversationMember).findOneBy({ conversationId: call.conversationId, userId });
  if (!call || !member || !call.participants.some((p) => p.userId === userId && !p.leftAt)) { res.sendStatus(403); return; }
  res.json({ conversationId: call.conversationId, callId: call.id });
  } catch (error: any) { res.status(503).json({ message: 'Call access is temporarily unavailable' }); }
});
app.post('/internal/group-calls/:callId/leave', async (req, res) => {
  try {
    const call = await AppDataSource.getRepository(ConversationCall).findOneBy({ id: req.params.callId });
    if (call?.status === 'ONGOING') await leaveGroupCall(String(req.body.userId || ''), call.conversationId, call.id);
    res.json({ success: true });
  } catch (error: any) { res.status(400).json({ message: error.message }); }
});

const uploadsDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use('/uploads', express.static(uploadsDir, {
  setHeaders: (res, filePath) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!/\.(png|jpe?g|gif|webp|mp4|webm|mp3|ogg|wav)$/i.test(filePath)) {
      res.setHeader('Content-Disposition', 'attachment');
    }
  },
}));

app.use('/conversations', chatRouter);
// Keep old /chat prefix for backward compatibility
app.use('/chat', chatRouter);
app.use('/messages', messageRouter);
app.use('/saved-messages', savedMessageRouter);
app.use('/cloud', cloudRouter);

app.get('/health', (_, res) => {
  res.json({
    status: 'ok',
    service: 'chat-service',
    timestamp: new Date().toISOString(),
  });
});

app.get('/ready', async (_, res) => {
  const dbInitialized = AppDataSource.isInitialized;
  let dbPingOk = false;
  let dbError: string | null = null;

  if (dbInitialized) {
    try {
      await AppDataSource.query('SELECT 1');
      dbPingOk = true;
    } catch (error: any) {
      dbError = error?.message || 'Database ping failed';
    }
  } else {
    dbError = 'DataSource is not initialized';
  }

const rabbit = getRabbitMQStatus();
  const redis = getRedisStatus();

  const ready = dbInitialized && dbPingOk;
  const statusCode = ready ? 200 : 503;

  res.status(statusCode).json({
    ready,
    checks: {
      database: {
        initialized: dbInitialized,
        ping: dbPingOk,
        error: dbError,
        host: config.db.host,
        port: config.db.port,
        database: config.db.database,
      },
      rabbitmq: rabbit,
      redis: redis,
    },
    timestamp: new Date().toISOString(),
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(attempt: number, baseMs: number, maxMs: number) {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.floor(Math.random() * Math.min(baseMs, exponential) * 0.25);
  return exponential + jitter;
}

async function initDatabaseWithRetry() {
  const attempts = config.db.connectRetryAttempts;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await ensureDatabase();
      if (!AppDataSource.isInitialized) {
        await AppDataSource.initialize();
      }
      console.log('Database connected');
      return;
    } catch (error: any) {
      const code = error?.code || 'UNKNOWN';
      const message = error?.message || 'Unknown database error';
      console.error(
        `[DB] Connection attempt ${attempt}/${attempts} failed (${code}): ${message}`
      );

      if (attempt >= attempts) {
        throw error;
      }

      const delayMs = retryDelay(
        attempt,
        config.db.connectRetryDelayMs,
        config.db.connectRetryMaxDelayMs
      );
      console.log(
        `[DB] Retrying in ${delayMs}ms (host=${config.db.host}, port=${config.db.port}, db=${config.db.database})`
      );
      await sleep(delayMs);
    }
  }
}

async function bootstrap() {
  try {
    await initDatabaseWithRetry();

    await connectRabbitMQ();
    await connectRedis();
    await startEventConsumer();
    stopDirectCallMonitor = startDirectCallMonitor();
    stopScheduledMessageWorker = startScheduledMessageWorker();
    syncAllUsers().catch(err => console.warn('[boot] syncAllUsers error:', err));

    app.listen(config.port, () => {
      console.log(`chat-service running on port ${config.port}`);
    });
  } catch (error) {
    console.error('Failed to start:', error);
    process.exit(1);
  }
}

process.on('SIGTERM', async () => {
  stopDirectCallMonitor?.();
  await stopScheduledMessageWorker?.();
  await closeRabbitMQ();
  await closeRedis();
  if (AppDataSource.isInitialized) {
    await AppDataSource.destroy();
  }
  process.exit(0);
});

bootstrap();
