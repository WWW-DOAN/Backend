import { Router, Response } from 'express';
import { body, param, query } from 'express-validator';
import { authenticate, AuthReq, validate } from '../middleware';
import * as savedMessageService from './saved-message.service';

const router = Router();

function errorStatus(error: any): number {
  const message = String(error?.message || '');
  if (/not found/i.test(message)) return 404;
  if (/not a member/i.test(message)) return 403;
  return 400;
}

// GET /saved-messages?cursor=...&limit=...
router.get(
  '/',
  authenticate,
  [
    query('cursor').optional().isString(),
    query('limit').optional().isInt({ min: 1, max: 100 }),
  ],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const limit = req.query.limit ? Number(req.query.limit) : 20;
      const data = await savedMessageService.listSavedMessages(
        req.userId!,
        req.query.cursor as string | undefined,
        limit
      );
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(errorStatus(error)).json({ message: error.message });
    }
  }
);

// GET /saved-messages/status/:messageId
router.get(
  '/status/:messageId',
  authenticate,
  [param('messageId').isUUID()],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const data = await savedMessageService.getSavedStatus(
        req.userId!,
        req.params.messageId
      );
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(errorStatus(error)).json({ message: error.message });
    }
  }
);

// POST /saved-messages  { messageId }
router.post(
  '/',
  authenticate,
  [body('messageId').isUUID()],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const data = await savedMessageService.saveMessage(
        req.userId!,
        req.body.messageId
      );
      res.status(data.duplicated ? 200 : 201).json({ success: true, data });
    } catch (error: any) {
      res.status(errorStatus(error)).json({ message: error.message });
    }
  }
);

// DELETE /saved-messages/:messageId
router.delete(
  '/:messageId',
  authenticate,
  [param('messageId').isUUID()],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const data = await savedMessageService.unsaveMessage(
        req.userId!,
        req.params.messageId
      );
      res.json({ success: true, data });
    } catch (error: any) {
      res.status(errorStatus(error)).json({ message: error.message });
    }
  }
);

export default router;
