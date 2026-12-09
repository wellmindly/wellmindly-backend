import { Request, Response, NextFunction } from 'express';
import { verifyToken, JwtPayload } from '../lib/jwt';
import { sendError } from '../utils/response';
import { Role } from '../generated/prisma/client';
import { isTokenStillValid } from '../lib/authState';

export interface AuthenticatedRequest extends Request {
  user?: JwtPayload;
}

export async function authenticateJWT(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    sendError(res, 'UNAUTHORIZED', 'Missing or invalid authorization token header', 401);
    return;
  }

  const token = authHeader.split(' ')[1];
  try {
    const payload = verifyToken(token);
    try {
      if (!(await isTokenStillValid(payload, token))) {
        sendError(res, 'INVALID_TOKEN', 'Account is no longer active', 401);
        return;
      }
    } catch (dbErr) {
      sendError(res, 'SERVICE_UNAVAILABLE', 'Unable to verify session, please retry', 503);
      return;
    }
    req.user = payload;
  } catch (err: any) {
    sendError(res, 'INVALID_TOKEN', 'Token verification failed or token expired', 401);
    return;
  }
  next();
}

export function requireRoles(allowedRoles: Role[]) {
  // SUPER_ADMIN satisfies any ADMIN requirement (same rule as authorizeRoles).
  const roles: Role[] = allowedRoles.includes('ADMIN' as Role) && !allowedRoles.includes('SUPER_ADMIN' as Role)
    ? [...allowedRoles, 'SUPER_ADMIN' as Role]
    : allowedRoles;
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      sendError(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }

    if (!roles.includes(req.user.role as Role)) {
      sendError(
        res,
        'FORBIDDEN',
        `Access denied. Required roles: ${allowedRoles.join(', ')}`,
        403
      );
      return;
    }

    next();
  };
}
