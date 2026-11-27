import { Request, Response, NextFunction } from 'express';
import { authService } from '../../services/auth.service.js';
import { UnauthorizedError, ForbiddenError } from '../errors/index.js';
import { AuthCookie, UserRole } from '../../constants/index.js';
import { UserPublicProfile } from '../../types/index.js';

declare global {
  namespace Express {
    interface Request {
      user?: UserPublicProfile;
    }
  }
}

/**
 * Strict authentication: Rejects request with 401 Unauthorized if no valid session exists.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token =
    req.cookies?.[AuthCookie.NAME] ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : '');

  if (!token) {
    return next(new UnauthorizedError('Authentication required. Please sign in.'));
  }

  try {
    const user = await authService.verifySession(token);
    if (!user) {
      return next(new UnauthorizedError('Invalid or expired authentication session.'));
    }

    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Optional authentication: Populates req.user if a valid token is provided,
 * but allows the request to continue gracefully for guest / fallback checkout.
 */
export async function optionalAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token =
    req.cookies?.[AuthCookie.NAME] ||
    (req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.split(' ')[1]
      : '');

  if (token) {
    try {
      const user = await authService.verifySession(token);
      if (user) {
        req.user = user;
      }
    } catch {
      // Gracefully continue without hard error
    }
  }

  next();
}

/**
 * Role-based authorization: Restricts endpoint access to specific roles (e.g. admin, finance_manager).
 */
export function requireRole(...allowedRoles: (UserRole | string)[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      return next(new UnauthorizedError('Authentication required.'));
    }

    if (!allowedRoles.includes(req.user.role)) {
      return next(
        new ForbiddenError(
          `Access forbidden: requires one of the following roles: [${allowedRoles.join(', ')}]`
        )
      );
    }

    next();
  };
}
