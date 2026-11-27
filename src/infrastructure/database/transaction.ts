import mongoose, { ClientSession } from 'mongoose';
import { isDatabaseConnected } from './connection.js';
import { logger } from '../../config/logger.js';

/**
 * Executes a database operation within a MongoDB transaction session.
 *
 * Automatically provisions a ClientSession when a replica set is active.
 * Gracefully falls back to standard execution if MongoDB is running as a standalone node.
 *
 * @param operation - Callback receiving the active ClientSession (or undefined if standalone).
 * @returns Result of the transactional operation.
 */
export async function withDatabaseTransaction<T>(
  operation: (session?: ClientSession) => Promise<T>
): Promise<T> {
  if (!isDatabaseConnected()) {
    return operation(undefined);
  }

  let session: ClientSession | undefined;
  try {
    session = await mongoose.startSession();
    let result: T;
    await session.withTransaction(async () => {
      result = await operation(session);
    });
    return result!;
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    if (
      errorMsg.includes('replica set') ||
      errorMsg.includes('Transaction numbers are only allowed')
    ) {
      logger.warn(
        '⚠️ MongoDB is running standalone without a replica set. Executing operations without transaction session.'
      );
      return operation(undefined);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession();
    }
  }
}
