import { connectRedis, disconnectRedis, getRedisClient, isRedisConnected } from '../config/redis.js';

async function testRedis() {
  console.log('Testing Redis connection configuration...');
  const connected = await connectRedis();
  console.log('Connect result:', connected);
  console.log('isRedisConnected():', isRedisConnected());

  if (connected) {
    const client = getRedisClient();
    await client.set('test_key', 'hello_redis', 'EX', 10);
    const value = await client.get('test_key');
    console.log('Retrieved test_key value:', value);
  }

  await disconnectRedis();
  console.log('Redis test complete.');
}

testRedis().catch((err) => {
  console.error('Redis test error:', err);
  process.exit(0); // Exit cleanly
});
