const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const args = ['compose', 'exec', '-T'];
if (process.env.TEST_PUBLIC_BACKEND_URL) args.push('-e', 'TEST_PUBLIC_BACKEND_URL');
args.push('auth-service', 'node', '--experimental-websocket');
const result = spawnSync('docker', args, {
  cwd: root, env: process.env,
  input: fs.readFileSync(path.join(__dirname, 'friend-notifications.cjs')),
  encoding: 'utf8', timeout: 90000,
});
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
