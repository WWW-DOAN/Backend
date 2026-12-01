import 'dotenv/config';

export function assertConfig(): void {
  const secret = process.env.JWT_SECRET || '';
  if (secret.length < 32) {
    throw new Error('JWT_SECRET phải được đặt và dài tối thiểu 32 ký tự');
  }
}

export const config = {
  port: Number(process.env.PORT) || 3000,
  jwtSecret: process.env.JWT_SECRET!,
  services: {
    auth: process.env.AUTH_SERVICE_URL || 'http://localhost:3001',
    chat: process.env.CHAT_SERVICE_URL || 'http://localhost:3003',
    chatbot: process.env.CHATBOT_SERVICE_URL || 'http://localhost:3005',
    realtime: process.env.REALTIME_SERVICE_URL || 'http://localhost:8080',
    sfu: process.env.SFU_SERVICE_URL || 'http://localhost:4000',
  },
  proxy: {
    timeoutMs: Number(process.env.GATEWAY_PROXY_TIMEOUT_MS) || 90000,
    retryAttempts: Number(process.env.GATEWAY_PROXY_RETRY_ATTEMPTS) || 2,
    retryDelayMs: Number(process.env.GATEWAY_PROXY_RETRY_DELAY_MS) || 3000,
  },
};
