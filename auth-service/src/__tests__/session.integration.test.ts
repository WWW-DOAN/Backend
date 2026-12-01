import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { DataSource } from 'typeorm';
import { AppDataSource, User, RefreshToken } from '../db';
import { config } from '../config';
import { login, refresh, logout } from '../auth/auth.service';
import { verifyLoginOtp, verifyRegistrationOtp } from '../auth/otp.service';
import { assertActiveSession, SessionPayload, SessionRevokedError } from '../auth/session.service';
import { authenticate, AuthReq } from '../middleware';
import * as redis from '../redis';
import * as rabbitmq from '../rabbitmq';

// Run against a disposable MariaDB database, never the application's database.
test('single active session on MariaDB', { skip: !process.env.SESSION_TEST_DB_HOST }, async t => {
  const source = new DataSource({
    type: 'mariadb',
    host: process.env.SESSION_TEST_DB_HOST,
    port: Number(process.env.SESSION_TEST_DB_PORT || 3306),
    username: 'root',
    password: 'session-test-only',
    database: 'session_test',
    entities: [User, RefreshToken],
    synchronize: true,
  });
  await source.initialize();
  t.after(async () => { await source.destroy(); });
  t.mock.method(AppDataSource, 'getRepository', source.getRepository.bind(source) as any);
  t.mock.method(AppDataSource, 'transaction', source.transaction.bind(source) as any);
  t.mock.method(rabbitmq, 'publishUserCreated', async () => {});
  const previousJwt = { ...config.jwt };
  Object.assign(config.jwt, {
    secret: 'session-test-access-secret-at-least-32-characters',
    refreshSecret: 'session-test-refresh-secret-at-least-32-characters',
    expiresIn: '1h', refreshExpiresIn: '2d',
  });
  t.after(() => { Object.assign(config.jwt, previousJwt); });

  const users = source.getRepository(User);
  const tokens = source.getRepository(RefreshToken);
  const user = await users.save(users.create({
    username: 'session-fixture', email: 'session@example.com', displayName: 'Session Fixture',
    passwordHash: await bcrypt.hash('secret123', 4), isActive: true,
  }));
  const payload = (accessToken: string) => jwt.verify(accessToken, config.jwt.secret) as SessionPayload;
  const active = (accessToken: string) => assertActiveSession(payload(accessToken));
  const signIn = () => login(user.email, 'secret123');

  await t.test('a second password login immediately invalidates both old tokens', async () => {
    const first = await signIn();
    const second = await signIn();
    assert.notEqual(payload(first.accessToken).sid, payload(second.accessToken).sid);
    await assert.rejects(active(first.accessToken), SessionRevokedError);
    await assert.rejects(refresh(first.refreshToken), SessionRevokedError);
    await active(second.accessToken);
    assert.equal(await tokens.countBy({ userId: user.id }), 1);

    let status = 200;
    let body: any;
    const res = { status: (value: number) => { status = value; return res; }, json: (value: any) => { body = value; } };
    await authenticate({ headers: { authorization: `Bearer ${first.accessToken}` } } as AuthReq, res as any, () => assert.fail());
    assert.equal(status, 401);
    assert.equal(body.code, 'SESSION_REVOKED');
  });

  await t.test('incorrect credentials preserve the existing session', async () => {
    const session = await signIn();
    await assert.rejects(login(user.email, 'wrong-password'));
    await active(session.accessToken);
  });

  await t.test('OTP and password logins replace each other', async st => {
    st.mock.method(redis, 'cacheGet', async () => ({ code: '123456', attempts: 0 }) as any);
    st.mock.method(redis, 'cacheDelete', async () => {});
    const password = await signIn();
    const otp = await verifyLoginOtp(user.email, '123456');
    await assert.rejects(active(password.accessToken), SessionRevokedError);
    await assert.rejects(refresh(password.refreshToken), SessionRevokedError);
    await active(otp.accessToken);
    const nextPassword = await signIn();
    await assert.rejects(active(otp.accessToken), SessionRevokedError);
    await assert.rejects(refresh(otp.refreshToken), SessionRevokedError);
    await active(nextPassword.accessToken);
  });

  await t.test('registration OTP also issues a tracked session', async st => {
    st.mock.method(redis, 'cacheGet', async (key: string) => (key.includes(':otp:')
      ? { code: '123456', attempts: 0 }
      : { username: 'new-session-user', email: 'new@example.com', password: 'secret123', displayName: 'New User' }) as any);
    st.mock.method(redis, 'cacheDelete', async () => {});
    const registration = await verifyRegistrationOtp('new@example.com', '123456');
    await active(registration.accessToken);
    assert.equal(await tokens.countBy({ userId: registration.user.id }), 1);
    const next = await login('new@example.com', 'secret123');
    await assert.rejects(active(registration.accessToken), SessionRevokedError);
    await active(next.accessToken);
  });

  await t.test('simultaneous logins leave exactly one usable session', async () => {
    const sessions = await Promise.all([signIn(), signIn(), signIn()]);
    const checks = await Promise.allSettled(sessions.map(session => active(session.accessToken)));
    assert.equal(checks.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(await tokens.countBy({ userId: user.id }), 1);
  });

  await t.test('rotation keeps the browser session and expires with the configured JWT lifetime', async () => {
    const session = await signIn();
    const rotated = await refresh(session.refreshToken);
    assert.equal(payload(session.accessToken).sid, payload(rotated.accessToken).sid);
    await active(session.accessToken);
    await active(rotated.accessToken);
    await assert.rejects(refresh(session.refreshToken), SessionRevokedError);
    const record = await tokens.findOneByOrFail({ userId: user.id });
    const decoded = jwt.decode(rotated.refreshToken) as jwt.JwtPayload;
    assert.equal(record.expiresAt.getTime(), decoded.exp! * 1000);
    assert.equal(decoded.exp! - decoded.iat!, 2 * 86400);
  });

  await t.test('concurrent rotation cannot reuse a consumed refresh token', async () => {
    const session = await signIn();
    const results = await Promise.allSettled([refresh(session.refreshToken), refresh(session.refreshToken)]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(await tokens.countBy({ userId: user.id }), 1);
    await active(session.accessToken);
  });

  await t.test('refresh racing a new login cannot revive the old session', async () => {
    for (const refreshFirst of [true, false]) {
      const old = await signIn();
      const operations = refreshFirst
        ? [refresh(old.refreshToken), signIn()]
        : [signIn(), refresh(old.refreshToken)];
      const results = await Promise.allSettled(operations);
      const loginResult = results[refreshFirst ? 1 : 0];
      assert.equal(loginResult.status, 'fulfilled');
      if (loginResult.status === 'fulfilled') await active(loginResult.value.accessToken);
      await assert.rejects(active(old.accessToken), SessionRevokedError);
      await assert.rejects(refresh(old.refreshToken), SessionRevokedError);
      assert.equal(await tokens.countBy({ userId: user.id }), 1);
    }
  });

  await t.test('a delayed logout from the old browser cannot log out the new browser', async () => {
    const old = await signIn();
    const current = await signIn();
    await logout(user.id, payload(old.accessToken).sid);
    await active(current.accessToken);
    await logout(user.id, payload(current.accessToken).sid);
    await assert.rejects(active(current.accessToken), SessionRevokedError);
    await assert.rejects(refresh(current.refreshToken), SessionRevokedError);
  });

  await t.test('disabled accounts and legacy JWTs cannot authenticate', async () => {
    const session = await signIn();
    await users.update(user.id, { isActive: false });
    await assert.rejects(active(session.accessToken), SessionRevokedError);
    await assert.rejects(refresh(session.refreshToken), SessionRevokedError);
    await users.update(user.id, { isActive: true });
    await assert.rejects(assertActiveSession({ sub: user.id, email: user.email } as SessionPayload), SessionRevokedError);
  });
});
