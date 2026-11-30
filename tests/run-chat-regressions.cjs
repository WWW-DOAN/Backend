const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const envFile = fs.readFileSync(path.join(root, '.env'), 'utf8');
const secret = process.env.JWT_SECRET || envFile.match(/^JWT_SECRET\s*=\s*["']?([^\r\n"']+)/m)?.[1]?.trim();
if (!secret) throw new Error('JWT_SECRET is required');
const result = spawnSync('docker', ['compose', 'exec', '-T', '-e', 'JWT_SECRET', 'chat-service', 'node', '--experimental-websocket'], {
  cwd: root, env: { ...process.env, JWT_SECRET: secret },
  input: fs.readFileSync(path.join(__dirname, 'chat-regressions.cjs')), encoding: 'utf8', timeout: 90000,
});
process.stdout.write(result.stdout || '');
process.stderr.write(result.stderr || '');
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
