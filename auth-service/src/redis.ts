import { createClient, RedisClientType } from 'redis';
import { config } from './config';

let redisClient: RedisClientType | null = null;
let redisConnected = false;

function redisReconnectDelay(retries: number) {
  const baseMs = 1000;
  const maxMs = config.redis.reconnectMaxDelayMs;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, retries - 1));
  const jitter = Math.floor(Math.random() * Math.min(baseMs, exponential) * 0.25);
  return exponential + jitter;
}

export async function connectRedis(): Promise<void> {
  try {
    redisClient = createClient({
      socket: {
        host: config.redis.host,
        port: config.redis.port,
        connectTimeout: 3000,
        reconnectStrategy: redisReconnectDelay,
      },
      password: config.redis.password || undefined,
    });

    redisClient.on('error', () => { redisConnected = false; });
    redisClient.on('ready', () => { redisConnected = true; });
    redisClient.on('end', () => { redisConnected = false; });

    await redisClient.connect();
    redisConnected = true;
  } catch {
    redisConnected = false;
  }
}

export async function closeRedis(): Promise<void> {
  if (redisClient) {
    if (redisClient.isOpen) {
      await redisClient.quit();
    }
    redisClient = null;
    redisConnected = false;
  }
}

function isRedisConnected(): boolean {
  return redisConnected && redisClient?.isOpen === true;
}

const PRESENCE_SET_KEY = 'presence:users:online';

export async function setUserOnline(userId: string): Promise<void> {
  if (!isRedisConnected()) return;
  try {
    await redisClient!.sAdd(PRESENCE_SET_KEY, userId);
    await redisClient!.persist(PRESENCE_SET_KEY);
  } catch {}
}

export async function setUserOffline(userId: string): Promise<void> {
  if (!isRedisConnected()) return;
  try {
    await redisClient!.sRem(PRESENCE_SET_KEY, userId);
  } catch {}
}

export async function isUserOnline(userId: string): Promise<boolean> {
  if (!isRedisConnected()) return false;
  try {
    return await redisClient!.sIsMember(PRESENCE_SET_KEY, userId);
  } catch {
    return false;
  }
}

export async function getOnlineUserIds(): Promise<string[]> {
  if (!isRedisConnected()) return [];
  try {
    return await redisClient!.sMembers(PRESENCE_SET_KEY);
  } catch {
    return [];
  }
}

export async function cacheGet<T = any>(key: string): Promise<T | null> {
  if (!isRedisConnected()) return null;
  try {
    const data = await redisClient!.get(key);
    return data ? JSON.parse(data) : null;
  } catch {
    return null;
  }
}

export async function cacheSet(key: string, value: any, ttlSeconds: number = 300): Promise<void> {
  if (!isRedisConnected()) return;
  try {
    await redisClient!.setEx(key, ttlSeconds, JSON.stringify(value));
  } catch (error) {
    console.error('Redis cacheSet error:', error);
  }
}

export async function cacheDelete(key: string): Promise<void> {
  if (!isRedisConnected()) return;
  try {
    await redisClient!.del(key);
  } catch (error) {
    console.error('Redis cacheDelete error:', error);
  }
}

export async function cacheTtl(key: string): Promise<number> {
  if (!isRedisConnected()) return -1;
  try {
    return await redisClient!.ttl(key);
  } catch {
    return -1;
  }
}
