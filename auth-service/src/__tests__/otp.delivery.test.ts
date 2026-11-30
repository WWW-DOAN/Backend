import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { AddressInfo } from 'node:net';
import express from 'express';
import nodemailer from 'nodemailer';
import authRouter from '../auth/auth.router';
import { MailDeliveryError, sendOtpEmail } from '../auth/mail.service';
import { AppDataSource } from '../db';
import * as redis from '../redis';

const mailEnvKeys = [
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM',
  'MAIL_HOST', 'MAIL_PORT', 'MAIL_USER', 'MAIL_PASS', 'MAIL_FROM',
];

function isolateMailEnv(t: TestContext) {
  const original = mailEnvKeys.map(key => [key, process.env[key]] as const);
  for (const key of mailEnvKeys) delete process.env[key];
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  t.mock.method(console, 'error', () => {});
}

function configureGmail() {
  Object.assign(process.env, {
    SMTP_HOST: 'smtp.gmail.com',
    SMTP_PORT: '587',
    SMTP_USER: 'sender@gmail.com',
    SMTP_PASS: 'abcd efgh ijkl mnop',
  });
}

test('missing SMTP credentials reject delivery without reporting success', async t => {
  isolateMailEnv(t);
  const transport = t.mock.method(nodemailer, 'createTransport');
  await assert.rejects(sendOtpEmail({ to: 'recipient@example.com', otp: '123456' }), MailDeliveryError);
  assert.equal(transport.mock.callCount(), 0);
});

for (const port of [587, 465]) {
  test(`Gmail port ${port} uses the sender account, App Password and correct TLS mode`, async t => {
    isolateMailEnv(t);
    configureGmail();
    process.env.SMTP_PORT = String(port);
    let transportOptions: any;
    let email: any;
    t.mock.method(nodemailer, 'createTransport', ((options: any) => {
      transportOptions = options;
      return {
        sendMail: async (message: any) => {
          email = message;
          return { accepted: ['recipient@example.com'], rejected: [] };
        },
      };
    }) as any);

    assert.equal(await sendOtpEmail({ to: 'recipient@example.com', otp: '123456', title: 'Khôi phục mật khẩu' }), true);
    assert.equal(transportOptions.port, port);
    assert.equal(transportOptions.secure, port === 465);
    assert.deepEqual(transportOptions.auth, { user: 'sender@gmail.com', pass: 'abcdefghijklmnop' });
    assert.deepEqual(email.from, { name: 'Zalo Web', address: 'sender@gmail.com' });
    assert.equal(email.to, 'recipient@example.com');
    assert.match(email.text, /123456/);
    assert.match(email.html, /123456/);
    assert.equal(email.subject, '[Zalo Web] Khôi phục mật khẩu');
  });
}

test('MAIL aliases and a custom sender still work with a non-Gmail provider', async t => {
  isolateMailEnv(t);
  Object.assign(process.env, {
    MAIL_HOST: 'smtp.example.com', MAIL_PORT: '587', MAIL_USER: 'sender@example.com',
    MAIL_PASS: 'password with spaces', MAIL_FROM: 'Zaho <sender@example.com>',
  });
  let transportOptions: any;
  let email: any;
  t.mock.method(nodemailer, 'createTransport', ((options: any) => {
    transportOptions = options;
    return { sendMail: async (message: any) => {
      email = message;
      return { accepted: ['recipient@example.com'] };
    } };
  }) as any);

  await sendOtpEmail({ to: 'recipient@example.com', otp: '123456' });
  assert.equal(transportOptions.host, 'smtp.example.com');
  assert.equal(transportOptions.auth.pass, 'password with spaces');
  assert.equal(email.from, 'Zaho <sender@example.com>');
});

test('an invalid SMTP port fails before connecting', async t => {
  isolateMailEnv(t);
  configureGmail();
  process.env.SMTP_PORT = 'invalid';
  const transport = t.mock.method(nodemailer, 'createTransport');
  await assert.rejects(sendOtpEmail({ to: 'recipient@example.com', otp: '123456' }), MailDeliveryError);
  assert.equal(transport.mock.callCount(), 0);
});

const flows = [
  { route: 'register', prefix: 'reg', body: { password: 'secret123', displayName: 'Test User' } },
  { route: 'forgot-password', prefix: 'forgot', body: {} },
  { route: 'login', prefix: 'login', body: {} },
];

for (const flow of flows) {
  for (const outcome of ['missing-config', 'smtp-error', 'recipient-rejected', 'accepted']) {
    test(`${flow.route}/send-otp handles ${outcome} and preserves retry behavior`, async t => {
      isolateMailEnv(t);
      if (outcome !== 'missing-config') configureGmail();
      const cache = new Map<string, { value: any; ttl: number }>();
      t.mock.method(redis, 'cacheSet', async (key: string, value: any, ttl = 300) => {
        cache.set(key, { value, ttl });
      });
      t.mock.method(redis, 'cacheDelete', async (key: string) => { cache.delete(key); });
      t.mock.method(redis, 'cacheTtl', async (key: string) => cache.get(key)?.ttl ?? -1);
      t.mock.method(AppDataSource, 'getRepository', (() => ({
        findOneBy: async ({ email }: { email?: string }) =>
          flow.prefix !== 'reg' && email ? { id: 'test-user', email, isActive: true } : null,
      })) as any);
      let email: any;
      let deliveries = 0;
      t.mock.method(nodemailer, 'createTransport', (() => ({
        sendMail: async (message: any) => {
          deliveries++;
          email = message;
          if (outcome === 'smtp-error') throw Object.assign(new Error('Authentication failed'), { code: 'EAUTH' });
          return { accepted: outcome === 'recipient-rejected' ? [] : ['recipient@example.com'] };
        },
      })) as any);

      const app = express();
      app.use(express.json());
      app.use('/auth', authRouter);
      const server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      }));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth/${flow.route}/send-otp`;
      const sendRequest = () => fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'Recipient@example.com', ...flow.body }),
      });

      const response = await sendRequest();
      const payload = await response.json() as any;
      if (outcome === 'accepted') {
        assert.equal(response.status, 200);
        assert.equal(payload.success, true);
        assert.equal(payload.email, 'recipient@example.com');
        assert.equal(payload.cooldown, 60);
        assert.equal(payload.devOtp, undefined);
        const record = cache.get(`auth:${flow.prefix}:otp:recipient@example.com`)!;
        assert.match(record.value.code, /^\d{6}$/);
        assert.equal(record.ttl, 300);
        assert.match(email.text, new RegExp(record.value.code));
        assert.equal(email.to, 'recipient@example.com');
        const retry = await sendRequest();
        assert.equal(retry.status, 400);
        await retry.json();
        assert.equal(deliveries, 1);
      } else {
        assert.equal(response.status, 503);
        assert.equal(payload.success, undefined);
        assert.equal(payload.devOtp, undefined);
        assert.ok(payload.message);
        assert.equal(cache.size, 0, 'failed delivery removes OTP, pending registration and cooldown');
        const retry = await sendRequest();
        assert.equal(retry.status, 503, 'failed delivery can be retried without a cooldown error');
        await retry.json();
        assert.equal(cache.size, 0);
      }
    });
  }
}
