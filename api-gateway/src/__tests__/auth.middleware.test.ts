import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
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

test('authenticate returns 401 when Authorization header is missing', () => {
  const req = { headers: {} } as AuthReq;
  const res = mockResponse();
  let nextCalled = false;

  authenticate(req, res, () => { nextCalled = true; });

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test('authenticate returns 401 when token is invalid', () => {
  const req = { headers: { authorization: 'Bearer invalid.jwt.token' } } as AuthReq;
  const res = mockResponse();
  let nextCalled = false;

  authenticate(req, res, () => { nextCalled = true; });

  assert.equal(res.statusCode, 401);
  assert.equal(nextCalled, false);
});

test('authenticate attaches userId and calls next() for valid JWT', () => {
  (config as any).jwtSecret = config.jwtSecret || 'test_jwt_secret_key';
  const token = jwt.sign({ sub: 'user-uuid-001' }, config.jwtSecret, { expiresIn: '1h' });
  const req = { headers: { authorization: `Bearer ${token}` } } as AuthReq;
  const res = mockResponse();
  let nextCalled = false;

  authenticate(req, res, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(req.userId, 'user-uuid-001');
});
