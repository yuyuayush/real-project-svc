import { Redis, RedisOptions } from 'ioredis';
import { env } from '../../../config/env.js';
import { logger } from '../../../config/logger.js';

const activeBullConnections = new Set<Redis>();

/**
 * Returns clean RedisOptions specifically formatted for BullMQ requirements.
 * BullMQ requires maxRetriesPerRequest: null on worker and event connections.
 */
export function getBullConnectionOptions(): RedisOptions {
  return {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
    retryStrategy(times: number) {
      if (times > 3) {
        return null; // Terminate retry loop after 3 attempts to prevent hanging offline tests
      }
      return Math.min(times * 150, 1000);
    },
    reconnectOnError(err) {
      const targetErrors = ['READONLY', 'ECONNRESET', 'ETIMEDOUT'];
      return targetErrors.some((code) => err.message.includes(code));
    },
  };
}

/**
 * Factory for creating dedicated BullMQ Redis client instances.
 * Workers and QueueEvents MUST have dedicated connections because they issue blocking commands.
 */
export function createBullRedisConnection(label: string): Redis {
  const options = getBullConnectionOptions();
  const client = new Redis(env.REDIS_URL, options);

  activeBullConnections.add(client);

  client.on('error', (err) => {
    logger.error({ label, err: err.message }, '❌ BullMQ Redis connection error');
  });

  client.on('ready', () => {
    logger.debug({ label }, ' BullMQ Redis connection ready');
  });

  client.on('close', () => {
    logger.debug({ label }, '🔌 BullMQ Redis connection closed');
  });

  return client;
}

/**
 * Cleanly close all active BullMQ Redis connections.
 */
export async function closeAllBullConnections(): Promise<void> {
  const closePromises = Array.from(activeBullConnections).map(async (client) => {
    try {
      if (client.status === 'ready' || client.status === 'connecting') {
        await client.quit();
      } else {
        client.disconnect();
      }
    } catch {
      client.disconnect();
    }
  });

  await Promise.all(closePromises);
  activeBullConnections.clear();
  logger.info('Closed all active BullMQ Redis connections.');
}
