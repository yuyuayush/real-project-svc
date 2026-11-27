import { Redis, RedisOptions } from 'ioredis';
import { env } from './env.js';
import { logger } from './logger.js';

let isConnected = false;
let redisClient: Redis | null = null;

/**
 * Configure Redis connection options with robust retry strategies and TLS/Cloud support.
 */
function createRedisClient(): Redis {
  const options: RedisOptions = {
    maxRetriesPerRequest: null, // Required for queue processors like BullMQ
    lazyConnect: true, // Connect explicitly via connectRedis()
    retryStrategy(times: number) {
      const delay = Math.min(times * 150, 3000);
      logger.info({ retryAttempt: times, nextDelayMs: delay }, '🔄 Retrying Redis connection...');
      return delay;
    },
    reconnectOnError(err) {
      const targetErrors = ['READONLY', 'ECONNRESET', 'ETIMEDOUT'];
      if (targetErrors.some((code) => err.message.includes(code))) {
        return true;
      }
      return false;
    },
  };

  const client = new Redis(env.REDIS_URL, options);

  client.on('connect', () => {
    logger.info('🔗 Connecting to Redis...');
  });

  client.on('ready', () => {
    isConnected = true;
    logger.info('🚀 Redis client ready and connected successfully');
  });

  client.on('error', (err) => {
    isConnected = false;
    logger.error({ err: err.message }, '❌ Redis connection error');
  });

  client.on('close', () => {
    isConnected = false;
    logger.warn('🔌 Redis connection closed');
  });

  client.on('reconnecting', (time: number) => {
    logger.info({ reconnectingInMs: time }, '🔄 Reconnecting to Redis...');
  });

  return client;
}

/**
 * Lazy singleton instance of Redis client.
 */
export function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = createRedisClient();
  }
  return redisClient;
}

/**
 * Connect to Redis instance with graceful error handling.
 */
export async function connectRedis(): Promise<boolean> {
  try {
    const client = getRedisClient();
    if (isConnected) return true;

    logger.info({ redisUrl: env.REDIS_URL.replace(/:([^@]+)@/, ':***@') }, 'Connecting to Redis...');
    await client.connect();
    isConnected = true;
    return true;
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { error: errorMsg },
      '⚠️ Redis connection failed or timed out. Application will operate with graceful degradation.'
    );
    return false;
  }
}

/**
 * Disconnect Redis cleanly during graceful shutdown.
 */
export async function disconnectRedis(): Promise<void> {
  if (redisClient) {
    try {
      logger.info('Closing Redis connection...');
      await redisClient.quit();
    } catch {
      redisClient.disconnect();
    } finally {
      isConnected = false;
      redisClient = null;
      logger.info('Redis connection closed.');
    }
  }
}

/**
 * Check whether the Redis client is currently connected and healthy.
 */
export function isRedisConnected(): boolean {
  return isConnected && redisClient?.status === 'ready';
}

// Export default singleton instance
export const redis = getRedisClient();
