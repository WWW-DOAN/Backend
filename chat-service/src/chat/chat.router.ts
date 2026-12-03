import { Router, Response } from 'express';
import { body, header, param, query } from 'express-validator';
import { authenticate, validate, AuthReq } from '../middleware';
import * as chatService from './chat.service';
import * as scheduledMessages from './scheduled-message.service';
import { SCHEDULED_MESSAGE_STATUSES, ScheduledMessageStatus } from '../db';
import conversationRouter from '../conversations/conversation.router';
import multer from 'multer';
import { generateCloudinarySignature } from './cloudinary';
import { config } from '../config';

// Chỉ cho phép các loại file an toàn (tránh upload HTML/SVG/script).
const ALLOWED_UPLOAD_MIME = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/mp4',
  'application/pdf', 'text/plain', 'text/csv',
  'application/zip',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (_req, file, callback) => {
    if (!ALLOWED_UPLOAD_MIME.has(file.mimetype)) {
      callback(new Error('Unsupported file type'));
      return;
    }
    callback(null, true);
  },
});

const router = Router();
// Mount full conversation feature routes so api-gateway endpoints are served from this router too.
router.use('/', conversationRouter);

/**
 * GET /conversations/:conversationId/messages
 * @header x-user-id string
 * @param conversationId string
 * @query limit number (default 50, max 100)
 * @query before string (ISO date, optional)
 */
router.get('/:conversationId/messages',
  authenticate,
  [
    query('limit').optional().isInt({ min: 1, max: 100 }),
    query('before').optional().isISO8601(),
  ],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 50;
      const before = req.query.before as string | undefined;
      const messages = await chatService.getConversationMessages(
        req.userId!,
        req.params.conversationId,
        limit,
        before
      );
      res.json({
        success: true,
        data: messages,
        meta: {
          total: messages.length,
          page: 1,
          limit: limit,
          totalPages: Math.ceil(messages.length / limit),
          hasNext: messages.length >= limit,
          hasPrev: false
        },
        timestamp: new Date().toISOString()
      });
    } catch (e: any) {
      res.status(404).json({ message: e.message });
    }
  }
);

/**
 * POST /conversations/:conversationId/messages
 * @header x-user-id string
 * @param conversationId string
 * @body content string
 * @body contentType string (default TEXT)
 */
function respondToScheduleError(res: Response, error: unknown) {
  if (error instanceof scheduledMessages.ScheduledMessageError) {
    return res.status(error.statusCode).json({ message: error.message });
  }
  if (error instanceof chatService.MessagePermissionError) {
    return res.status(403).json({ message: error.message, code: (error as any).code });
  }
  if ((error as any)?.code === 'BLOCK_STATUS_UNAVAILABLE') {
    return res.status(503).json({ message: (error as Error).message, code: 'BLOCK_STATUS_UNAVAILABLE' });
  }
  console.error('[Scheduled messages] API operation failed:', error);
  return res.status(500).json({ message: 'Scheduled message operation failed' });
}

router.post('/:conversationId/scheduled-messages',
  authenticate,
  [
    param('conversationId').isUUID(),
    header('Idempotency-Key').optional().isUUID(),
    header('X-Idempotency-Key').optional().isUUID(),
    body('content').isString().bail().trim().isLength({ min: 1, max: 4000 }),
    body('scheduledAt').isString().bail().isISO8601({ strict: true, strictSeparator: true })
      .matches(/(?:Z|[+-]\d{2}:\d{2})$/),
  ],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const data = await scheduledMessages.scheduleMessage(
        req.userId!, req.params.conversationId, req.body.content, new Date(req.body.scheduledAt),
        req.get('Idempotency-Key') ?? req.get('X-Idempotency-Key'),
      );
      return res.status(201).json({ success: true, data });
    } catch (error) {
      return respondToScheduleError(res, error);
    }
  },
);

router.get('/:conversationId/scheduled-messages',
  authenticate,
  [
    param('conversationId').isUUID(),
    query('status').optional().isIn([...SCHEDULED_MESSAGE_STATUSES]),
    query('offset').optional().isInt({ min: 0 }),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const data = await scheduledMessages.listScheduledMessages(
        req.userId!, req.params.conversationId, req.query.status as ScheduledMessageStatus | undefined,
        Number(req.query.offset ?? 0), Number(req.query.limit ?? 50),
      );
      return res.json({ success: true, data });
    } catch (error) {
      return respondToScheduleError(res, error);
    }
  },
);

router.delete('/:conversationId/scheduled-messages/:id',
  authenticate,
  [param('conversationId').isUUID(), param('id').isUUID()],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const data = await scheduledMessages.cancelScheduledMessage(req.userId!, req.params.conversationId, req.params.id);
      return res.json({ success: true, data });
    } catch (error) {
      return respondToScheduleError(res, error);
    }
  },
);

router.post('/:conversationId/messages',
  authenticate,
  [
    body('content').optional().isString(),
    body('contentType').optional().isString(),
    body('attachments').optional().isArray(),
    body('reply_to_id').optional({ nullable: true }).isString(),
    body('client_message_id').optional({ nullable: true }).isString(),
  ],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const { content, contentType, attachments, reply_to_id, client_message_id } = req.body;
      if (!content && (!attachments || attachments.length === 0)) {
        return res.status(400).json({ message: 'Message must contain content or at least one attachment' });
      }
      const message = await chatService.sendMessage(
        req.userId!,
        req.params.conversationId,
        content || '',
        contentType,
        attachments || [],
        reply_to_id || null,
        client_message_id || null
      );
      res.status(201).json(message);
    } catch (e: any) {
      res.status(e.statusCode || 400).json({ message: e.message, code: e.code });
    }
  }
);

/**
 * POST /media/cloudinary-sign
 * @header x-user-id string
 * @body resourceType string (optional)
 * @body transformation string (optional)
 */
router.post('/media/cloudinary-sign',
  authenticate,
  (req, res) => {
    try {
      const { resourceType, transformation } = req.body;
      const userId = req.headers['x-user-id'];
      const folder = `${config.cloudinary.uploadFolder}/${userId}`;

      const signResult = generateCloudinarySignature({
        resourceType: resourceType || 'auto',
        folder,
        transformation,
      });

      res.json({ success: true, data: signResult });
    } catch (error) {
      console.error('[Cloudinary Sign Error]', error);
      res.status(500).json({ message: 'Failed to generate Cloudinary signature' });
    }
  }
);

/**
 * POST /media/upload
 * @header x-user-id string
 * @body file (multipart/form-data)
 */
router.post('/media/upload',
  authenticate,
  upload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          message: 'No file uploaded'
        });
      }

      const uploadResult = await chatService.uploadMedia(
        req.headers['x-user-id'] as string,
        req.file
      );

      res.status(200).json({
        success: true,
        data: uploadResult,
        message: 'File uploaded successfully'
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: error.message || 'Upload failed'
      });
    }
  }
);

router.use((err: any, _req: any, res: Response, _next: any) => {
  // Multer/fileFilter errors
  if (err) {
    res.status(400).json({ success: false, message: err.message || 'Upload rejected' });
    return;
  }
});

export default router;
