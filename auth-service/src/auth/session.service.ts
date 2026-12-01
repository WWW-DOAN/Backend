import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { AppDataSource, RefreshToken, User } from '../db';
import { config } from '../config';

export interface SessionPayload {
  sub: string;
  email: string;
  sid: string;
}

export class SessionRevokedError extends Error {
  readonly code = 'SESSION_REVOKED';

  constructor() {
    super('Phiên đăng nhập đã kết thúc. Vui lòng đăng nhập lại.');
  }
}

function signTokens(payload: SessionPayload) {
  const accessToken = jwt.sign(payload, config.jwt.secret, {
    expiresIn: config.jwt.expiresIn as jwt.SignOptions['expiresIn'],
  });
  const refreshToken = jwt.sign({ ...payload, jti: randomUUID() }, config.jwt.refreshSecret, {
    expiresIn: config.jwt.refreshExpiresIn as jwt.SignOptions['expiresIn'],
  });
  const { exp } = jwt.decode(refreshToken) as jwt.JwtPayload;
  return { accessToken, refreshToken, expiresAt: new Date(exp! * 1000) };
}

// All session mutations lock the user row, including simultaneous logins/refreshes.
export async function createLoginSession(user: Pick<User, 'id' | 'email'>) {
  return AppDataSource.transaction(async manager => {
    const current = await manager.getRepository(User).findOne({
      where: { id: user.id }, lock: { mode: 'pessimistic_write' },
    });
    if (!current?.isActive) throw new SessionRevokedError();

    const sid = randomUUID();
    const tokens = signTokens({ sub: current.id, email: current.email, sid });
    const repo = manager.getRepository(RefreshToken);
    await repo.delete({ userId: current.id });
    await repo.save(repo.create({
      id: sid, userId: current.id, token: tokens.refreshToken, expiresAt: tokens.expiresAt,
    }));
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  });
}

export async function assertActiveSession(payload: SessionPayload): Promise<void> {
  if (typeof payload.sub !== 'string' || !payload.sub || typeof payload.sid !== 'string' || !payload.sid) {
    throw new SessionRevokedError();
  }
  const record = await AppDataSource.getRepository(RefreshToken).findOneBy({
    id: payload.sid, userId: payload.sub,
  });
  if (!record || record.expiresAt.getTime() <= Date.now()) throw new SessionRevokedError();
  const user = await AppDataSource.getRepository(User).findOneBy({ id: payload.sub });
  if (!user?.isActive) throw new SessionRevokedError();
}

export async function rotateSession(refreshToken: string) {
  const payload = jwt.verify(refreshToken, config.jwt.refreshSecret, { algorithms: ['HS256'] }) as SessionPayload;
  if (!payload.sub || !payload.sid) throw new SessionRevokedError();

  return AppDataSource.transaction(async manager => {
    const user = await manager.getRepository(User).findOne({
      where: { id: payload.sub }, lock: { mode: 'pessimistic_write' },
    });
    if (!user?.isActive) throw new SessionRevokedError();
    const repo = manager.getRepository(RefreshToken);
    const record = await repo.findOneBy({ id: payload.sid, userId: user.id, token: refreshToken });
    if (!record || record.expiresAt.getTime() <= Date.now()) throw new SessionRevokedError();

    // Keep the session ID stable when rotating so other tabs in this browser remain valid.
    const tokens = signTokens({ sub: user.id, email: user.email, sid: record.id });
    record.token = tokens.refreshToken;
    record.expiresAt = tokens.expiresAt;
    await repo.save(record);
    const { exp, iat } = jwt.decode(tokens.accessToken) as jwt.JwtPayload;
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresIn: exp! - iat! };
  });
}
