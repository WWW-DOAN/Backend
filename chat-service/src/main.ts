import 'reflect-metadata';
import path from 'path';
import fs from 'fs';
import express from 'express';
import cors from 'cors';
import { AppDataSource, ensureDatabase } from './db';
import { config } from './config';
import { connectRabbitMQ, closeRabbitMQ, getRabbitMQStatus } from './rabbitmq';
import { connectRedis, closeRedis, getRedisStatus } from './redis';
import { startEventConsumer } from './events/consumer';
import { syncAllUsers } from './events/user-sync';
import chatRouter from './chat/chat.router';
import messageRouter from './messages/message.router';
import cloudRouter from './cloud/cloud.router';

const app = express();
app.use(cors(), express.json());

const uploadsDir = path.join(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
app.use('/uploads', express.static(uploadsDir));

app.use('/conversations', chatRouter);
// Keep old /chat prefix for backward compatibility
app.use('/chat', chatRouter);
app.use('/messages', messageRouter);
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
      await AppDataSource.query(
        "ALTER TABLE group_call_sessions ADD COLUMN IF NOT EXISTS type VARCHAR(20) DEFAULT 'AUDIO'"
      ).catch(() => {});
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
  await closeRabbitMQ();
  await closeRedis();
  if (AppDataSource.isInitialized) {
    await AppDataSource.destroy();
  }
  process.exit(0);
});

bootstrap();
