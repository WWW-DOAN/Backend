import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isSessionActive } from './session-client.js';

test('SFU checks the active session and rejects revoked tokens and outages', async t => {
  let status = 200;
  let authorization;
  const server = createServer((req, res) => {
    assert.equal(req.url, '/auth/session');
    authorization = req.headers.authorization;
    res.writeHead(status).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await isSessionActive('current-token', url), true);
  assert.equal(authorization, 'Bearer current-token');
  status = 401;
  assert.equal(await isSessionActive('old-token', url), false);
  status = 503;
  assert.equal(await isSessionActive('current-token', url), false);
  assert.equal(await isSessionActive('', url), false);
});
