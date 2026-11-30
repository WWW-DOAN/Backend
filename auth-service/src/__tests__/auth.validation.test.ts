import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

test('bcrypt hashes and verifies password accurately', async () => {
  const hash = await bcrypt.hash('secret123', 10);
  assert.notEqual(hash, 'secret123');
  assert.equal(await bcrypt.compare('secret123', hash), true);
  assert.equal(await bcrypt.compare('wrongpass', hash), false);
});

test('JWT verification rejects expired or tampered tokens', () => {
  const secret = 'test_jwt_secret';
  const valid = jwt.sign({ sub: 'u1' }, secret, { expiresIn: '10m' });
  const decoded = jwt.verify(valid, secret) as { sub: string };
  assert.equal(decoded.sub, 'u1');

  assert.throws(() => jwt.verify(valid, 'wrong_secret'));
  const expired = jwt.sign({ sub: 'u1' }, secret, { expiresIn: -1 });
  assert.throws(() => jwt.verify(expired, secret));
});
