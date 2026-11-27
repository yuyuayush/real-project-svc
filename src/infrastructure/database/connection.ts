import mongoose from 'mongoose';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

let isConnected = false;

/**
 * Connects to MongoDB database with connection event listeners and timeouts.
 *
 * @returns boolean indicating whether the connection was established.
 */
export async function connectDatabase(): Promise<boolean> {
  if (isConnected) return true;

  try {
    const maskedUri = env.MONGODB_URI.replace(/:([^@]+)@/, ':***@');
    logger.info({ uri: maskedUri }, 'Connecting to MongoDB database...');

    await mongoose.connect(env.MONGODB_URI, {
      serverSelectionTimeoutMS: 4000,
    } as any);

    isConnected = true;
    logger.info(' Successfully connected to MongoDB database');

    mongoose.connection.on('error', (err) => {
      logger.error({ err }, 'MongoDB connection error');
    });

    mongoose.connection.on('disconnected', () => {
      logger.warn('MongoDB disconnected');
      isConnected = false;
    });

    return true;
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.warn(
      { error: errorMsg },
      'MongoDB connection failed. Operating with in-memory / fallback resilience.'
    );
    return false;
  }
}

/**
 * Disconnects from MongoDB database cleanly during graceful shutdown.
 */
export async function disconnectDatabase(): Promise<void> {
  if (isConnected || mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    isConnected = false;
    logger.info('MongoDB connection closed.');
  }
}

/**
 * Checks whether the MongoDB connection is active and ready (readyState === 1).
 */
export function isDatabaseConnected(): boolean {
  return isConnected && mongoose.connection.readyState === 1;
}
