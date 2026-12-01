import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import { authenticate, AuthReq } from '../middleware';
import { config } from '../config';

function mockResponse() {
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

test('authenticate returns 401 when Authorization header is missing', async () => {
  const req = { headers: {} } as AuthReq;
  const res = mockResponse();
  let nextCalled = false;

  await authenticate(req, res, () => { nextCalled = true; });

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test('authenticate returns 401 when token is invalid', async () => {
  const req = { headers: { authorization: 'Bearer invalid.jwt.token' } } as AuthReq;
  const res = mockResponse();
  let nextCalled = false;

  await authenticate(req, res, () => { nextCalled = true; });

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test('authenticate attaches userId only for an active session', async t => {
  (config as any).jwtSecret = config.jwtSecret || 'test_jwt_secret_key';
  const token = jwt.sign({ sub: 'user-uuid-001', sid: 'session-001' }, config.jwtSecret, { expiresIn: '1h' });
  t.mock.method(axios, 'get', async (_url: string, options: any) => {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return { data: { userId: 'user-uuid-001', sessionId: 'session-001' } };
  });
  const req = { headers: { authorization: `Bearer ${token}` } } as AuthReq;
  const res = mockResponse();
  let nextCalled = false;

  await authenticate(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(req.userId, 'user-uuid-001');
});

test('a signed JWT from a replaced session cannot access chat or GraphQL', async t => {
  config.jwtSecret ||= 'test_jwt_secret_key';
  const token = jwt.sign({ sub: 'user-uuid-001', sid: 'old-session' }, config.jwtSecret);
  t.mock.method(axios, 'get', async () => {
    throw { isAxiosError: true, response: { status: 401, data: { code: 'SESSION_REVOKED' } } };
  });
  const req = { headers: { authorization: `Bearer ${token}` } } as AuthReq;
  const res = mockResponse();
  let nextCalled = false;
  await authenticate(req, res, () => { nextCalled = true; });
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'SESSION_REVOKED');
  assert.equal(nextCalled, false);
});

test('an unavailable session service returns 503 without reporting a revoked session', async t => {
  config.jwtSecret ||= 'test_jwt_secret_key';
  const token = jwt.sign({ sub: 'user-uuid-001', sid: 'session-001' }, config.jwtSecret);
  t.mock.method(axios, 'get', async () => { throw new Error('ECONNREFUSED'); });
  const res = mockResponse();
  await authenticate({ headers: { authorization: `Bearer ${token}` } } as AuthReq, res, () => assert.fail());
  assert.equal(res.statusCode, 503);
});

test('legacy JWTs without a session ID require a fresh login', async () => {
  config.jwtSecret ||= 'test_jwt_secret_key';
  const token = jwt.sign({ sub: 'user-uuid-001' }, config.jwtSecret);
  const res = mockResponse();
  await authenticate({ headers: { authorization: `Bearer ${token}` } } as AuthReq, res, () => assert.fail());
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'SESSION_REVOKED');
});
