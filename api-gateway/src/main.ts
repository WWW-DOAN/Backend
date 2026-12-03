import express, { RequestHandler } from 'express';
import { createServer } from 'http';
import path from 'path';
import cors from 'cors';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';
import compression from 'compression';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ApolloServer } from '@apollo/server';
import { expressMiddleware as apolloMiddleware } from '@apollo/server/express4';
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer';
import { config, assertConfig } from './config';
import { authenticate, AuthReq } from './middleware';
import { proxy } from './proxy';
import multer from 'multer';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { typeDefs } from './graphql/schema';
import { resolvers } from './graphql/resolvers';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024,
  },
});

function rateLimitKey(req: express.Request): string {
  const authorization = req.headers.authorization;
  if (authorization) {
    const token = authorization.split(' ')[1];
    if (token) {
      try {
        const payload = jwt.verify(token, config.jwtSecret) as { sub?: string };
        if (payload.sub) return `user:${payload.sub}`;
      } catch {
        // Token sai/hết hạn: rơi về giới hạn theo IP.
      }
    }
  }
  return `ip:${ipKeyGenerator(req.ip || '')}`;
}

function createLimiter(name: string, windowMs: number, max: number, message: string): RequestHandler {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: rateLimitKey,
    message: { success: false, message },
    handler: (req, res) => {
      console.warn(`[RateLimit] ${name} blocked ${rateLimitKey(req)} ${req.method} ${req.originalUrl}`);
      res.status(429).json({ success: false, message });
    },
  });
}

const apiLimiter = createLimiter(
  'api',
  15 * 60 * 1000,
  Number(process.env.RATE_LIMIT_API_MAX) || 15000,
  'Too many requests, please try again later',
);

const authPublicLimiter = createLimiter(
  'auth-public',
  15 * 60 * 1000,
  Number(process.env.RATE_LIMIT_AUTH_PUBLIC_MAX) || 20,
  'Too many auth attempts, please try again later',
);

const messageWriteLimiter = createLimiter(
  'message-write',
  Number(process.env.RATE_LIMIT_MESSAGE_WRITE_WINDOW_MS) || 5 * 1000,
  Number(process.env.RATE_LIMIT_MESSAGE_WRITE_MAX) || 15,
  'You are sending messages too quickly',
);

const uploadLimiter = createLimiter(
  'upload',
  15 * 60 * 1000,
  Number(process.env.RATE_LIMIT_UPLOAD_MAX) || 30,
  'Too many uploads, please try again later',
);

const chatbotLimiter = createLimiter(
  'chatbot',
  15 * 60 * 1000,
  Number(process.env.RATE_LIMIT_CHATBOT_MAX) || 60,
  'Too many chatbot requests, please try again later',
);

const app = express();
app.use(compression({ threshold: 1024 }));
const corsAllowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const corsOptions: cors.CorsOptions = {
  origin: corsAllowedOrigins.length
    ? (origin, callback) => callback(null, !origin || corsAllowedOrigins.includes(origin))
    : true,
  credentials: false,
};

app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));
app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' }));

try {
  const swaggerDoc = YAML.load(path.resolve(__dirname, '../openapi.yaml'));
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDoc));
} catch (err) {
  console.warn('[Swagger] Failed to load openapi.yaml:', (err as Error).message);
}

app.use('/api', apiLimiter);

// Auth routes (public)
app.post('/api/auth/register', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/register`));
app.post('/api/auth/register/send-otp', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/register/send-otp`));
app.post('/api/auth/register/verify-otp', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/register/verify-otp`));
app.post('/api/auth/login', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/login`));
app.post('/api/auth/login/send-otp', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/login/send-otp`));
app.post('/api/auth/login/verify-otp', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/login/verify-otp`));
app.post('/api/auth/forgot-password/send-otp', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/forgot-password/send-otp`));
app.post('/api/auth/forgot-password/reset', authPublicLimiter, (req, res) => proxy(req, res, `${config.services.auth}/auth/forgot-password/reset`));
app.post('/api/auth/refresh', (req, res) => proxy(req, res, `${config.services.auth}/auth/refresh`));
app.get('/api/auth/session', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return proxy(req, res, `${config.services.auth}/auth/session`);
});
app.post('/api/auth/logout', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/auth/logout`));
app.post('/api/auth/change-password', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/auth/change-password`));

// User routes (protected)
app.get('/api/users/me', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/users/me`));
app.put('/api/users/me', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/users/me`));
app.get('/api/users/search', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/users/search`));
app.get('/api/users/:id', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/users/${req.params.id}`));

// 1. Quản lý Conversation cơ bản

// 1.1 Lấy danh sách conversations
app.get('/api/conversations', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations`, true));
app.get('/api/conversations/ice-servers', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/ice-servers`, true));
app.use('/api/sfu', authenticate, (req, res) => proxy(req, res, `${config.services.sfu}/api${req.path}`, true));
app.use('/api/conversations/:conversationId/group-calls', authenticate, (req, res) =>
  proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/group-calls${req.path === '/' ? '' : req.path}`, true));
app.get('/api/conversations/link-preview', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/link-preview`, true));

// 1.2 Lấy conversation theo ID
app.get('/api/conversations/:conversationId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}`, true));

// 1.3 Tạo conversation nhóm
app.post('/api/conversations/group', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/group`, true));

// 1.4 Tạo conversation trực tiếp
app.post('/api/conversations/direct', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/direct`, true));

// 1.5 Cập nhật conversation
app.patch('/api/conversations/:conversationId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}`, true));

// Keep old routes for backward compatibility
app.post('/api/conversations', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations`, true));

// 2. Quản lý Thành viên

// 2.1 Thêm thành viên
app.post('/api/conversations/:conversationId/members', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/members`, true));

// 2.2 Xóa thành viên
app.delete('/api/conversations/:conversationId/members/:memberId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/members/${req.params.memberId}`, true));

// 2.3 Rời conversation
app.post('/api/conversations/:conversationId/leave', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/leave`, true));

// 2.4 Chuyển quyền trưởng nhóm
app.post('/api/conversations/:conversationId/transfer-ownership', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/transfer-ownership`, true));

// 2.5 Cập nhật vai trò thành viên
app.patch('/api/conversations/:conversationId/members/:memberId/role', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/members/${req.params.memberId}/role`, true));

// 2.6 Cập nhật cài đặt cá nhân
app.patch('/api/conversations/:conversationId/settings', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/settings`, true));

// 3. Quản lý Lời mời nhóm

// 3.1 Gửi lời mời
app.post('/api/conversations/:conversationId/invites', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/invites`, true));

// 3.2 Lấy lời mời đang chờ
app.get('/api/conversations/invites/pending', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/invites/pending`, true));

// 3.3 Chấp nhận lời mời
app.post('/api/conversations/:conversationId/invites/:inviteId/accept', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/invites/${req.params.inviteId}/accept`, true));

// 3.4 Từ chối lời mời
app.post('/api/conversations/:conversationId/invites/:inviteId/reject', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/invites/${req.params.inviteId}/reject`, true));

// 3.5 Hủy lời mời
app.post('/api/conversations/:conversationId/invites/:inviteId/cancel', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/invites/${req.params.inviteId}/cancel`, true));

// 3.6 Link mời nhóm (Invite Link)
app.get('/api/conversations/:conversationId/invite-link', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/invite-link`, true));
app.post('/api/conversations/:conversationId/invite-link/reset', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/invite-link/reset`, true));
app.post('/api/conversations/join-by-code/:inviteCode', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/join-by-code/${req.params.inviteCode}`, true));

// 4. Quản lý Poll (Bình chọn)

// 4.1 Tạo poll
app.post('/api/conversations/:conversationId/polls', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls`, true));

// 4.2 Lấy danh sách polls
app.get('/api/conversations/:conversationId/polls', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls`, true));

// 4.3 Chi tiết poll
app.get('/api/conversations/:conversationId/polls/:pollId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}`, true));

// 4.4 Chỉnh sửa poll
app.patch('/api/conversations/:conversationId/polls/:pollId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}`, true));

// 4.5 Bình chọn
app.post('/api/conversations/:conversationId/polls/:pollId/vote', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}/vote`, true));

// 4.6 Thu hồi bình chọn
app.delete('/api/conversations/:conversationId/polls/:pollId/vote', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}/vote`, true));

// 4.7 Thêm lựa chọn
app.post('/api/conversations/:conversationId/polls/:pollId/options', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}/options`, true));

// 4.8 Xóa lựa chọn
app.delete('/api/conversations/:conversationId/polls/:pollId/options/:optionId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}/options/${req.params.optionId}`, true));

// 4.9 Đóng poll
app.post('/api/conversations/:conversationId/polls/:pollId/close', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}/close`, true));

// 4.10 Xóa poll
app.delete('/api/conversations/:conversationId/polls/:pollId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/polls/${req.params.pollId}`, true));

// 5. Quản lý Call (Cuộc gọi)

// 5.1 Bắt đầu cuộc gọi
app.post('/api/conversations/:conversationId/calls', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/calls`, true));

// 5.2 Lịch sử cuộc gọi
app.get('/api/conversations/:conversationId/calls', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/calls`, true));

// 5.3 Trạng thái cuộc gọi
app.get('/api/conversations/:conversationId/call-state', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/call-state`, true));

app.get('/api/conversations/:conversationId/calls/:callId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/calls/${req.params.callId}`, true));
app.post('/api/conversations/:conversationId/calls/:callId/heartbeat', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/calls/${req.params.callId}/heartbeat`, true));

// 5.4 Tham gia cuộc gọi
app.post('/api/conversations/:conversationId/calls/:callId/join', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/calls/${req.params.callId}/join`, true));

// 5.5 Kết thúc cuộc gọi
app.post('/api/conversations/:conversationId/calls/:callId/end', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/calls/${req.params.callId}/end`, true));

// 5.6 Từ chối cuộc gọi
app.post('/api/conversations/:conversationId/calls/:callId/reject', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/calls/${req.params.callId}/reject`, true));

// 6. Các chức năng khác

// 6.1 Đánh dấu đã đọc
app.post('/api/conversations/:conversationId/read', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/read`, true));

// 6.2 Ghim conversation
app.post('/api/conversations/:conversationId/pin', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/pin`, true));

// 6.3 Bỏ ghim conversation
app.delete('/api/conversations/:conversationId/pin', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/pin`, true));

// 6.4 Cập nhật cài đặt nhóm
app.patch('/api/conversations/:conversationId/group-settings', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/group-settings`, true));

// 6.4b Lấy cài đặt nhóm
app.get('/api/conversations/:conversationId/group-settings', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/group-settings`, true));

// 6.4c Yêu cầu tham gia nhóm (chờ duyệt)
app.get('/api/conversations/:conversationId/join-requests', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/join-requests`, true));
app.post('/api/conversations/:conversationId/join-requests/:requestId/approve', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/join-requests/${req.params.requestId}/approve`, true));
app.post('/api/conversations/:conversationId/join-requests/:requestId/reject', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/join-requests/${req.params.requestId}/reject`, true));

// 6.5 Giải tán nhóm
app.post('/api/conversations/:conversationId/disband', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/disband`, true));

// Message routes (backward compatibility)
app.get('/api/conversations/:conversationId/messages', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/messages`, true));
app.post('/api/conversations/:conversationId/messages', authenticate, messageWriteLimiter, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/messages`, true));
app.post('/api/conversations/:conversationId/scheduled-messages', authenticate, messageWriteLimiter, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/scheduled-messages`, true));
app.get('/api/conversations/:conversationId/scheduled-messages', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/scheduled-messages`, true));
app.delete('/api/conversations/:conversationId/scheduled-messages/:id', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/conversations/${req.params.conversationId}/scheduled-messages/${req.params.id}`, true));

// 7. Message management routes
app.get('/api/messages/:conversationId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}`, true));
app.get('/api/messages/:conversationId/search', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/search`, true));
app.get('/api/messages/:conversationId/:createdAt/:messageId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/${req.params.createdAt}/${req.params.messageId}`, true));
app.patch('/api/messages/:conversationId/:createdAt/:messageId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/${req.params.createdAt}/${req.params.messageId}`, true));
app.delete('/api/messages/:conversationId/:createdAt/:messageId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/${req.params.createdAt}/${req.params.messageId}`, true));
app.post('/api/messages/forward', authenticate, messageWriteLimiter, (req, res) => proxy(req, res, `${config.services.chat}/messages/forward`, true));
app.post('/api/messages/forward/batch', authenticate, messageWriteLimiter, (req, res) => proxy(req, res, `${config.services.chat}/messages/forward/batch`, true));
app.post('/api/messages/:conversationId/hide', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/hide`, true));
app.post('/api/messages/:conversationId/:createdAt/:messageId/pin', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/${req.params.createdAt}/${req.params.messageId}/pin`, true));
app.delete('/api/messages/:conversationId/:createdAt/:messageId/pin', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/${req.params.createdAt}/${req.params.messageId}/pin`, true));
app.get('/api/messages/:conversationId/pins', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/pins`, true));
app.get('/api/messages/:messageId/reactions', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.messageId}/reactions`, true));
app.get('/api/messages/conversation/:conversationId/reactions', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/conversation/${req.params.conversationId}/reactions`, true));
app.post('/api/messages/:conversationId/:createdAt/:messageId/reactions', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/${req.params.createdAt}/${req.params.messageId}/reactions`, true));
app.delete('/api/messages/:conversationId/:createdAt/:messageId/reactions', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/${req.params.conversationId}/${req.params.createdAt}/${req.params.messageId}/reactions`, true));
app.get('/api/v1/messages/lookup/:messageId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/messages/v1/messages/lookup/${req.params.messageId}`, true));

// 7.1 Saved messages (tin nhắn đã lưu)
app.get('/api/saved-messages', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/saved-messages`, true));
app.get('/api/saved-messages/status/:messageId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/saved-messages/status/${req.params.messageId}`, true));
app.post('/api/saved-messages', authenticate, messageWriteLimiter, (req, res) => proxy(req, res, `${config.services.chat}/saved-messages`, true));
app.delete('/api/saved-messages/:messageId', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/saved-messages/${req.params.messageId}`, true));

// AI Chatbot routes (protected)
app.get('/api/chatbot/conversations', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/conversations`, true));
app.post('/api/chatbot/conversations', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/conversations`, true));
app.get('/api/chatbot/conversations/:conversationId', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/conversations/${req.params.conversationId}`, true));
app.delete('/api/chatbot/conversations/:conversationId', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/conversations/${req.params.conversationId}`, true));
app.get('/api/chatbot/conversations/:conversationId/messages', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/conversations/${req.params.conversationId}/messages`, true));
app.post('/api/chatbot/conversations/:conversationId/messages', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/conversations/${req.params.conversationId}/messages`, true));
app.post('/api/chatbot/group-assistant', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/group-assistant`, true));
app.post('/api/chatbot/vision-qa', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/vision-qa`, true));
app.post('/api/chatbot/smart-replies', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/smart-replies`, true));
app.post('/api/chatbot/translate', authenticate, chatbotLimiter, (req, res) => proxy(req, res, `${config.services.chatbot}/chatbot/translate`, true));

// Personal Cloud routes (protected)
app.get('/api/cloud/folders', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/cloud/folders`, true));
app.post('/api/cloud/folders', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/cloud/folders`, true));
app.delete('/api/cloud/folders/:id', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/cloud/folders/${req.params.id}`, true));

app.get('/api/cloud/files', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/cloud/files`, true));
app.post('/api/cloud/files', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/cloud/files`, true));
app.delete('/api/cloud/files/:id', authenticate, (req, res) => proxy(req, res, `${config.services.chat}/cloud/files/${req.params.id}`, true));
// Friend routes (protected)
app.get('/api/friends', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends`));
app.get('/api/friends/blocked', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/blocked`));
app.get('/api/friends/requests/pending', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/requests/pending`));
app.get('/api/friends/requests/sent', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/requests/sent`));
app.post('/api/friends/requests', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/requests`));
app.put('/api/friends/requests/:requestId', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/requests/${req.params.requestId}`));
app.delete('/api/friends/requests/:requestId', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/requests/${req.params.requestId}`));
app.delete('/api/friends/:friendId', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/${req.params.friendId}`));
app.post('/api/friends/:userId/block', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/${req.params.userId}/block`));
app.delete('/api/friends/:userId/block', authenticate, (req, res) => proxy(req, res, `${config.services.auth}/friends/${req.params.userId}/block`));

// Cloudinary signed upload (proxy → chat-service)
app.post('/api/media/cloudinary-sign', authenticate, uploadLimiter, (req, res) =>
  proxy(req, res, `${config.services.chat}/conversations/media/cloudinary-sign`, true));

// Media upload routes (protected)
app.post('/api/media/upload', authenticate, uploadLimiter, upload.single('file'), (req, res) => proxy(req, res, `${config.services.chat}/conversations/media/upload`, true));
app.use('/api/uploads', (req, res) => proxy(req, res, `${config.services.chat}/uploads`));
app.use('/uploads', (req, res) => proxy(req, res, `${config.services.chat}/uploads`));

app.get('/health', (_, res) => res.json({ status: 'ok' }));
app.get('/api/presence/online', authenticate, (req, res) =>
  proxy(req, res, `${config.services.auth}/api/presence/online`, true));

async function bootstrap() {
  assertConfig();
  const httpServer = createServer(app);

  const apollo = new ApolloServer({
    typeDefs,
    resolvers,
    plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
  });
  await apollo.start();

  // GraphQL endpoint (authenticated)
  app.use(
    '/graphql',
    cors<cors.CorsRequest>(corsOptions),
    express.json(),
    authenticate,
    apolloMiddleware(apollo, {
      context: async ({ req }: { req: express.Request }) => ({ userId: (req as AuthReq).userId }),
    } as any),
  );

  // Proxy STOMP/SockJS (/ws) → realtime-service
  app.use('/ws', createProxyMiddleware({
    target: config.services.realtime,
    changeOrigin: true,
    ws: true,
    pathRewrite: (path: string) => path === '/' ? '/ws' : `/ws${path}`,
    on: {
      proxyReq: (proxyReq, req) => {
        if (req.headers.authorization) {
          proxyReq.setHeader('Authorization', req.headers.authorization);
        }
      },
    },
  }));
  httpServer.listen(config.port, () => {
    console.log(`API Gateway :${config.port}`);
    console.log(`GraphQL :${config.port}/graphql`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start API Gateway:', err);
  process.exit(1);
});
