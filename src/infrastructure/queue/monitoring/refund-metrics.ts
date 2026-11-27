/**
 * In-memory observability metrics tracker for refund processing and retries.
 * Exposes counters for Prometheus / OpenTelemetry / Health endpoints.
 */
export interface RefundMetricsSnapshot {
  retryAttempts: number;
  retryExhaustion: number;
  permanentFailures: number;
  refundsSuccessfullyRecovered: number;
  refundsPendingManualReview: number;
}

class RefundMetrics {
  private retryAttempts = 0;
  private retryExhaustion = 0;
  private permanentFailures = 0;
  private refundsSuccessfullyRecovered = 0;
  private refundsPendingManualReview = 0;

  incrementRetryAttempts(count: number = 1): void {
    this.retryAttempts += count;
  }

  incrementRetryExhaustion(count: number = 1): void {
    this.retryExhaustion += count;
  }

  incrementPermanentFailures(count: number = 1): void {
    this.permanentFailures += count;
  }

  incrementRefundsSuccessfullyRecovered(count: number = 1): void {
    this.refundsSuccessfullyRecovered += count;
  }

  incrementRefundsPendingManualReview(count: number = 1): void {
    this.refundsPendingManualReview += count;
  }

  getSnapshot(): RefundMetricsSnapshot {
    return {
      retryAttempts: this.retryAttempts,
      retryExhaustion: this.retryExhaustion,
      permanentFailures: this.permanentFailures,
      refundsSuccessfullyRecovered: this.refundsSuccessfullyRecovered,
      refundsPendingManualReview: this.refundsPendingManualReview,
    };
  }

  reset(): void {
    this.retryAttempts = 0;
    this.retryExhaustion = 0;
    this.permanentFailures = 0;
    this.refundsSuccessfullyRecovered = 0;
    this.refundsPendingManualReview = 0;
  }
}

export const refundMetrics = new RefundMetrics();
