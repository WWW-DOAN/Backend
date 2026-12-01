import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { validationResult } from 'express-validator';
import { config } from './config';
import { assertActiveSession, SessionPayload, SessionRevokedError } from './auth/session.service';

export interface AuthReq extends Request {
  userId?: string;
  userEmail?: string;
  sessionId?: string;
}

export async function authenticate(req: AuthReq, res: Response, next: NextFunction): Promise<void> {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) { res.status(401).json({ message: 'Unauthorized' }); return; }
  try {
    const p = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] }) as SessionPayload;
    await assertActiveSession(p);
    req.userId = p.sub;
    req.userEmail = p.email;
    req.sessionId = p.sid;
    next();
  } catch (error) {
    if (error instanceof SessionRevokedError) {
      res.status(401).json({ code: error.code, message: error.message });
    } else if (error instanceof jwt.JsonWebTokenError) {
      res.status(401).json({ message: 'Invalid token' });
    } else {
      res.status(503).json({ message: 'Session service unavailable' });
    }
  }
}

export function validate(req: Request, res: Response, next: NextFunction): void {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    console.log('[Validator] Failed:', req.originalUrl, errors.array(), 'Body:', req.body);
    res.status(400).json({ errors: errors.array() });
    return;
  }
  next();
}
