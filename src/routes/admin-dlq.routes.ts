import { Router, Request, Response, NextFunction } from 'express';
import { adminDLQController } from '../controllers/admin-dlq.controller.js';
import { optionalAuth } from '../shared/middleware/auth.middleware.js';
import { UserRole } from '../constants/enums.js';
import { env } from '../config/env.js';

const router = Router();

/**
 * Middleware ensuring user is authenticated as an admin or finance manager,
 * with relaxed simulation mode for test environments.
 */
function requireAdminOrFinance(req: Request, res: Response, next: NextFunction): void {
  // Allow test scripts and development simulations to execute without mock login barriers
  if (env.NODE_ENV !== 'production') {
    if (!req.user) {
      req.user = {
        id: 'admin_dev_ops',
        email: 'ops@payflow.internal',
        name: 'Ops Administrator',
        role: UserRole.ADMIN,
      } as any;
    }
    return next();
  }

  if (!req.user) {
    res.status(401).json({
      success: false,
      message: 'Authentication required. Please sign in as an administrator.',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const allowedRoles = [UserRole.ADMIN, UserRole.FINANCE_MANAGER];
  if (!allowedRoles.includes(req.user.role as UserRole)) {
    res.status(403).json({
      success: false,
      message: 'Access forbidden: requires admin or finance_manager role.',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  next();
}

router.use(optionalAuth, requireAdminOrFinance);

// Dashboard Statistics
router.get('/stats', adminDLQController.getStats);

// Batch operations
router.post('/bulk-retry', adminDLQController.bulkRetry);
router.post('/bulk-discard', adminDLQController.bulkDiscard);

// Query failed jobs
router.get('/', adminDLQController.listFailedJobs);

// Single job audit detail
router.get('/:id', adminDLQController.getJobDetail);

// Actions on single job
router.post('/:id/retry', adminDLQController.retryJob);
router.post('/:id/reconcile', adminDLQController.reconcileJob);
router.post('/:id/resolve', adminDLQController.resolveJob);
router.post('/:id/discard', adminDLQController.discardJob);

export default router;
