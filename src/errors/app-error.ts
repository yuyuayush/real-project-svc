export * from '../shared/errors/index.js';
import { AppError } from '../shared/errors/index.js';

export class PaymentGatewayError extends AppError {
  constructor(message: string = 'Payment processing failed', details?: unknown) {
    super(message, 402, 'PAYMENT_GATEWAY_ERROR', details);
  }
}
