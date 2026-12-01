import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import { config } from './config';

export interface AuthReq extends Request {
  userId?: string;
}

export async function authenticate(req: AuthReq, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;
  
  if (!authHeader) {
    res.status(401).json({ message: 'Unauthorized - No auth header' });
    return;
  }
  
  const token = authHeader.split(' ')[1];
  if (!token) {
    res.status(401).json({ message: 'Unauthorized - No token' });
    return;
  }
  
  try {
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as { sub: string; sid?: string };
    if (!payload.sub || !payload.sid) {
      res.status(401).json({ code: 'SESSION_REVOKED', message: 'Please log in again' });
      return;
    }
    const session = await axios.get(`${config.services.auth}/auth/session`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 5000,
    });
    if (session.data.userId !== payload.sub || session.data.sessionId !== payload.sid) {
      res.status(401).json({ code: 'SESSION_REVOKED', message: 'Please log in again' });
      return;
    }
    req.userId = payload.sub;
    next();
  } catch (err) {
    if (err instanceof jwt.JsonWebTokenError) {
      res.status(401).json({ message: 'Invalid token' });
    } else if (axios.isAxiosError(err) && err.response?.status === 401) {
      res.status(401).json(err.response.data);
    } else {
      res.status(503).json({ message: 'Session service unavailable' });
    }
  }
}
