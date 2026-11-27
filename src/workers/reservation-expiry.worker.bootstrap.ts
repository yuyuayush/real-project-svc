/**
 * Standalone Reservation Expiry Worker Bootstrap Entry Point
 *
 * Runs the BullMQ reservation expiration worker as an isolated, independently
 * scalable microservice process separate from the Express HTTP API server.
 *
 * Handles:
 * - Independent Redis connection creation (as required by BullMQ)
 * - Independent MongoDB connection initialization
 * - Graceful shutdown on SIGTERM / SIGINT signals
 * - Clean connection drainage
 *
 * Usage:
 *   npm --prefix real-project-svc run worker:reservation-expiry
 *   or: tsx src/workers/reservation-expiry.worker.bootstrap.ts
 */

import os from 'os';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { connectRedis, disconnectRedis } from '../config/redis.js';
import {
  startReservationExpirationWorker,
  closeReservationExpirationWorker,
} from '../infrastructure/queue/workers/reservation-expiration.worker.js';
import {
  getReservationExpirationQueue,
  closeReservationExpirationQueue,
} from '../infrastructure/queue/queues/reservation-expiration.queue.js';
import { reservationExpirationSweeper } from '../schedulers/reservation-expiration.sweeper.js';
import { closeAllBullConnections } from '../infrastructure/queue/redis/redis.connection.js';

let isShuttingDown = false;

async function bootstrap() {
  logger.info('\n========================================================================');
  logger.info('🚀 [RESERVATION EXPIRY WORKER PROCESS INITIALIZING]');
  logger.info(`📋 Hostname   : ${os.hostname()} (PID: ${process.pid})`);
  logger.info(`🌍 Environment: ${env.NODE_ENV}`);
  logger.info(`⚙️  Concurrency: ${env.QUEUE_CONCURRENCY || 5}`);
  logger.info(`📬 Queue Name : inventory-reservation-expiry`);
  logger.info('========================================================================\n');

  // 1. Connect to MongoDB database
  await connectDatabase();

  // 2. Connect to Redis cache / pubsub
  await connectRedis();

  // 3. Initialize BullMQ Queue and Worker instances
  getReservationExpirationQueue();
  const worker = startReservationExpirationWorker();

  // 4. Start periodic background recovery sweeper
  reservationExpirationSweeper.start(30000); // 30s interval

  logger.info(
    { queue: 'inventory-reservation-expiry', pid: process.pid },
    '🎉 Reservation Expiration Worker is active and processing delayed jobs.'
  );

  return worker;
}

async function shutdown(signal: string) {
  if (isShuttingDown) {
    logger.warn('Shutdown already in progress. Ignoring duplicate signal.');
    return;
  }
  isShuttingDown = true;

  logger.info({ signal, pid: process.pid }, '🛑 Initiating graceful Reservation Expiry Worker shutdown...');

  // Force kill if graceful shutdown hangs beyond 15 seconds
  const forceKillTimeout = setTimeout(() => {
    logger.fatal('Force-terminating worker process after shutdown timeout (15s).');
    process.exit(1);
  }, 15000);

  try {
    // 1. Stop recovery sweeper
    reservationExpirationSweeper.stop();

    // 2. Close BullMQ worker (drain active jobs)
    logger.info('Draining and closing BullMQ reservation worker...');
    await closeReservationExpirationWorker();

    // 3. Close BullMQ queue
    logger.info('Closing reservation expiration queue...');
    await closeReservationExpirationQueue();

    // 4. Close dedicated BullMQ Redis connection pools
    logger.info('Closing BullMQ dedicated Redis connections...');
    await closeAllBullConnections();

    // 5. Disconnect generic Redis client
    await disconnectRedis();

    // 6. Disconnect MongoDB
    logger.info('Disconnecting MongoDB connection...');
    await disconnectDatabase();

    clearTimeout(forceKillTimeout);
    logger.info('🔒 Reservation Expiry Worker shutdown completed cleanly. Exiting.');
    process.exit(0);
  } catch (err: unknown) {
    logger.error({ err }, 'Error during worker shutdown sequence');
    clearTimeout(forceKillTimeout);
    process.exit(1);
  }
}

// Register process exit listeners for graceful container / node shutdown
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err: Error) => {
  logger.fatal({ err: err.message, stack: err.stack }, 'Uncaught exception in reservation worker process');
  shutdown('uncaughtException').catch(() => process.exit(1));
});

process.on('unhandledRejection', (reason: unknown) => {
  logger.error({ reason }, 'Unhandled rejection in reservation worker process');
});

// Auto-run if executed directly
if (process.argv[1]?.includes('reservation-expiry.worker.bootstrap')) {
  bootstrap().catch((err) => {
    logger.fatal({ err }, 'Failed to bootstrap reservation expiration worker');
    process.exit(1);
  });
}
