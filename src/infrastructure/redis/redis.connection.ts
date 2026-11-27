import {
  getRedisClient,
  connectRedis,
  disconnectRedis,
  isRedisConnected,
  redis,
} from '../../config/redis.js';

export {
  getRedisClient,
  connectRedis,
  disconnectRedis,
  isRedisConnected,
  redis,
};

export const redisClient = getRedisClient();

export function getRedisHealth() {
  return {
    connected: isRedisConnected(),
    status: getRedisClient().status,
  };
}
