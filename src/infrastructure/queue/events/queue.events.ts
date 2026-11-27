import { QueueEvents } from 'bullmq';
import { QUEUE_NAMES } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { getEmailQueue } from '../queues/email.queue.js';
import { getInvoiceQueue } from '../queues/invoice.queue.js';
import { getReservationExpirationQueue } from '../queues/reservation-expiration.queue.js';
import { getReconciliationQueue } from '../queues/reconciliation.queue.js';
import { getRefundQueue } from '../queues/refund.queue.js';
import { QueueHealthStats } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let emailQueueEventsInstance: QueueEvents | null = null;
let invoiceQueueEventsInstance: QueueEvents | null = null;
let reservationQueueEventsInstance: QueueEvents | null = null;
let reconciliationQueueEventsInstance: QueueEvents | null = null;
let refundQueueEventsInstance: QueueEvents | null = null;

/**
 * Initializes BullMQ Email QueueEvents listener for monitoring.
 */
export function initEmailQueueEvents(): QueueEvents {
  if (emailQueueEventsInstance) {
    return emailQueueEventsInstance;
  }

  // QueueEvents requires its own dedicated blocking Redis connection
  const eventsConnection = createBullRedisConnection('events:email');

  emailQueueEventsInstance = new QueueEvents(QUEUE_NAMES.EMAIL, {
    connection: eventsConnection,
  });

  emailQueueEventsInstance.on('error', (err) => {
    logger.error({ queue: QUEUE_NAMES.EMAIL, err: err.message }, '❌ Email QueueEvents error');
  });

  return emailQueueEventsInstance;
}

/**
 * Retrieve real-time health and count statistics for the email queue.
 */
export async function getEmailQueueHealth(): Promise<QueueHealthStats> {
  const queue = getEmailQueue();
  try {
    const counts = await queue.getJobCounts(
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed'
    );

    const isPaused = await queue.isPaused();

    return {
      queueName: QUEUE_NAMES.EMAIL,
      isPaused,
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
    };
  } catch (err: unknown) {
    logger.warn({ queue: QUEUE_NAMES.EMAIL, err }, 'Failed to query email queue health from Redis');
    return {
      queueName: QUEUE_NAMES.EMAIL,
      isPaused: false,
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    };
  }
}

/**
 * Cleanly close the Email QueueEvents listener.
 */
export async function closeEmailQueueEvents(): Promise<void> {
  if (emailQueueEventsInstance) {
    try {
      await emailQueueEventsInstance.close();
      logger.info({ queue: QUEUE_NAMES.EMAIL }, 'Closed Email QueueEvents listener.');
    } catch (err: unknown) {
      logger.debug({ queue: QUEUE_NAMES.EMAIL, err }, 'Email QueueEvents closed with notice');
    } finally {
      emailQueueEventsInstance = null;
    }
  }
}

/**
 * Initializes BullMQ Invoice QueueEvents listener for monitoring.
 */
export function initInvoiceQueueEvents(): QueueEvents {
  if (invoiceQueueEventsInstance) {
    return invoiceQueueEventsInstance;
  }

  const eventsConnection = createBullRedisConnection('events:invoice');

  invoiceQueueEventsInstance = new QueueEvents(QUEUE_NAMES.INVOICE, {
    connection: eventsConnection,
  });

  invoiceQueueEventsInstance.on('error', (err) => {
    logger.error({ queue: QUEUE_NAMES.INVOICE, err: err.message }, '❌ Invoice QueueEvents error');
  });

  return invoiceQueueEventsInstance;
}

/**
 * Retrieve real-time health and count statistics for the invoice queue.
 */
export async function getInvoiceQueueHealth(): Promise<QueueHealthStats> {
  const queue = getInvoiceQueue();
  try {
    const counts = await queue.getJobCounts(
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed'
    );

    const isPaused = await queue.isPaused();

    return {
      queueName: QUEUE_NAMES.INVOICE,
      isPaused,
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
    };
  } catch (err: unknown) {
    logger.warn({ queue: QUEUE_NAMES.INVOICE, err }, 'Failed to query invoice queue health from Redis');
    return {
      queueName: QUEUE_NAMES.INVOICE,
      isPaused: false,
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    };
  }
}

/**
 * Cleanly close the Invoice QueueEvents listener.
 */
export async function closeInvoiceQueueEvents(): Promise<void> {
  if (invoiceQueueEventsInstance) {
    try {
      await invoiceQueueEventsInstance.close();
      logger.info({ queue: QUEUE_NAMES.INVOICE }, 'Closed Invoice QueueEvents listener.');
    } catch (err: unknown) {
      logger.debug({ queue: QUEUE_NAMES.INVOICE, err }, 'Invoice QueueEvents closed with notice');
    } finally {
      invoiceQueueEventsInstance = null;
    }
  }
}

/**
 * Initializes BullMQ Reservation Expiration QueueEvents listener for monitoring.
 */
export function initReservationExpirationQueueEvents(): QueueEvents {
  if (reservationQueueEventsInstance) {
    return reservationQueueEventsInstance;
  }

  const eventsConnection = createBullRedisConnection('events:inventory-reservation-expiry');

  reservationQueueEventsInstance = new QueueEvents(QUEUE_NAMES.RESERVATION_EXPIRATION, {
    connection: eventsConnection,
  });

  reservationQueueEventsInstance.on('error', (err) => {
    logger.error({ queue: QUEUE_NAMES.RESERVATION_EXPIRATION, err: err.message }, '❌ Reservation Expiration QueueEvents error');
  });

  return reservationQueueEventsInstance;
}

/**
 * Retrieve real-time health and count statistics for the reservation expiration queue.
 */
export async function getReservationExpirationQueueHealth(): Promise<QueueHealthStats> {
  const queue = getReservationExpirationQueue();
  try {
    const counts = await queue.getJobCounts(
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed'
    );

    const isPaused = await queue.isPaused();

    return {
      queueName: QUEUE_NAMES.RESERVATION_EXPIRATION,
      isPaused,
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
    };
  } catch (err: unknown) {
    logger.warn({ queue: QUEUE_NAMES.RESERVATION_EXPIRATION, err }, 'Failed to query reservation expiration queue health from Redis');
    return {
      queueName: QUEUE_NAMES.RESERVATION_EXPIRATION,
      isPaused: false,
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    };
  }
}

/**
 * Cleanly close the Reservation Expiration QueueEvents listener.
 */
export async function closeReservationExpirationQueueEvents(): Promise<void> {
  if (reservationQueueEventsInstance) {
    try {
      await reservationQueueEventsInstance.close();
      logger.info({ queue: QUEUE_NAMES.RESERVATION_EXPIRATION }, 'Closed Reservation Expiration QueueEvents listener.');
    } catch (err: unknown) {
      logger.debug({ queue: QUEUE_NAMES.RESERVATION_EXPIRATION, err }, 'Reservation QueueEvents closed with notice');
    } finally {
      reservationQueueEventsInstance = null;
    }
  }
}

/**
 * Initializes BullMQ Reconciliation QueueEvents listener for monitoring.
 */
export function initReconciliationQueueEvents(): QueueEvents {
  if (reconciliationQueueEventsInstance) {
    return reconciliationQueueEventsInstance;
  }

  const eventsConnection = createBullRedisConnection('events:reconciliation');

  reconciliationQueueEventsInstance = new QueueEvents(QUEUE_NAMES.RECONCILIATION, {
    connection: eventsConnection,
  });

  reconciliationQueueEventsInstance.on('error', (err) => {
    logger.error({ queue: QUEUE_NAMES.RECONCILIATION, err: err.message }, '❌ Reconciliation QueueEvents error');
  });

  return reconciliationQueueEventsInstance;
}

/**
 * Retrieve real-time health and count statistics for the reconciliation queue.
 */
export async function getReconciliationQueueHealth(): Promise<QueueHealthStats> {
  const queue = getReconciliationQueue();
  try {
    const counts = await queue.getJobCounts(
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed'
    );

    const isPaused = await queue.isPaused();

    return {
      queueName: QUEUE_NAMES.RECONCILIATION,
      isPaused,
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
    };
  } catch (err: unknown) {
    logger.warn({ queue: QUEUE_NAMES.RECONCILIATION, err }, 'Failed to query reconciliation queue health from Redis');
    return {
      queueName: QUEUE_NAMES.RECONCILIATION,
      isPaused: false,
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    };
  }
}

/**
 * Cleanly close the Reconciliation QueueEvents listener.
 */
export async function closeReconciliationQueueEvents(): Promise<void> {
  if (reconciliationQueueEventsInstance) {
    try {
      await reconciliationQueueEventsInstance.close();
      logger.info({ queue: QUEUE_NAMES.RECONCILIATION }, 'Closed Reconciliation QueueEvents listener.');
    } catch (err: unknown) {
      logger.debug({ queue: QUEUE_NAMES.RECONCILIATION, err }, 'Reconciliation QueueEvents closed with notice');
    } finally {
      reconciliationQueueEventsInstance = null;
    }
  }
}

/**
 * Initializes BullMQ Refund QueueEvents listener for monitoring.
 */
export function initRefundQueueEvents(): QueueEvents {
  if (refundQueueEventsInstance) {
    return refundQueueEventsInstance;
  }

  const eventsConnection = createBullRedisConnection('events:refund');

  refundQueueEventsInstance = new QueueEvents(QUEUE_NAMES.REFUND, {
    connection: eventsConnection,
  });

  refundQueueEventsInstance.on('error', (err) => {
    logger.error({ queue: QUEUE_NAMES.REFUND, err: err.message }, '❌ Refund QueueEvents error');
  });

  return refundQueueEventsInstance;
}

/**
 * Retrieve real-time health and count statistics for the refund queue.
 */
export async function getRefundQueueHealth(): Promise<QueueHealthStats> {
  const queue = getRefundQueue();
  try {
    const counts = await queue.getJobCounts(
      'waiting',
      'active',
      'completed',
      'failed',
      'delayed'
    );

    const isPaused = await queue.isPaused();

    return {
      queueName: QUEUE_NAMES.REFUND,
      isPaused,
      waiting: counts.waiting || 0,
      active: counts.active || 0,
      completed: counts.completed || 0,
      failed: counts.failed || 0,
      delayed: counts.delayed || 0,
    };
  } catch (err: unknown) {
    logger.warn({ queue: QUEUE_NAMES.REFUND, err }, 'Failed to query refund queue health from Redis');
    return {
      queueName: QUEUE_NAMES.REFUND,
      isPaused: false,
      waiting: 0,
      active: 0,
      completed: 0,
      failed: 0,
      delayed: 0,
    };
  }
}

/**
 * Cleanly close the Refund QueueEvents listener.
 */
export async function closeRefundQueueEvents(): Promise<void> {
  if (refundQueueEventsInstance) {
    try {
      await refundQueueEventsInstance.close();
      logger.info({ queue: QUEUE_NAMES.REFUND }, 'Closed Refund QueueEvents listener.');
    } catch (err: unknown) {
      logger.debug({ queue: QUEUE_NAMES.REFUND, err }, 'Refund QueueEvents closed with notice');
    } finally {
      refundQueueEventsInstance = null;
    }
  }
}


