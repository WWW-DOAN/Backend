import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { query } from 'express-validator';
import { authenticate, validate, AuthReq } from '../middleware';
import * as userService from './user.service';

const router = Router();

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function hasValidInternalKey(req: Request): boolean {
  const expected = process.env.INTERNAL_API_KEY || '';
  const provided = req.headers['x-internal-api-key'];
  return Boolean(expected) && typeof provided === 'string' && safeEqual(provided, expected);
}

/** Chỉ service nội bộ (có x-internal-api-key) mới được gọi. */
function internalOnly(req: Request, res: Response, next: NextFunction): void {
  if (!hasValidInternalKey(req)) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }
  next();
}

/**
 * Chấp nhận internal key hoặc JWT của user.
 * Dùng cho các route vừa phục vụ nội bộ vừa phục vụ FE qua Gateway.
 */
function internalOrUser(req: AuthReq, res: Response, next: NextFunction): void {
  if (hasValidInternalKey(req)) {
    next();
    return;
  }
  authenticate(req, res, next);
}

/**
 * GET /users/me
 * @header Authorization Bearer <accessToken>
 */
router.get('/me', authenticate, async (req: AuthReq, res: Response) => {
  try { res.json(await userService.getById(req.userId!, true)); }
  catch (e: any) { res.status(404).json({ message: e.message }); }
});

/**
 * GET /users/all
 * Internal only — chat-service dùng cho lần sync đầu.
 */
router.get('/all', internalOnly, async (_req: Request, res: Response) => {
  try {
    const users = await userService.getAll();
    res.json({ success: true, data: users });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e.message });
  }
});

/**
 * GET /users/batch?ids=id1,id2,id3
 * Internal only — chat-service dùng để lookup theo lô.
 */
router.get('/batch',
  internalOnly,
  [query('ids').isString().notEmpty()],
  validate,
  async (req: Request, res: Response) => {
    try {
      const ids = (req.query.ids as string).split(',').filter(Boolean);
      const users = await userService.getByIds(ids);
      res.json({ success: true, data: users });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message });
    }
  }
);

/**
 * GET /users/search
 * @header Authorization Bearer <accessToken>
 */
router.get('/search',
  authenticate,
  [query('q').trim().notEmpty(), query('limit').optional().isInt({ min: 1, max: 100 }), query('offset').optional().isInt({ min: 0 })],
  validate,
  async (req: AuthReq, res: Response) => {
    const limit = req.query.limit ? Number(req.query.limit) : 20;
    const offset = req.query.offset ? Number(req.query.offset) : 0;

    const users = await userService.search(
      req.query.q as string,
      limit,
      offset,
      req.userId,
    );

    res.json({
      success: true,
      data: users,
      meta: {
        total: users.length,
        page: Math.floor(offset / limit) + 1,
        limit,
        totalPages: Math.ceil(users.length / limit),
      },
      message: 'Search completed successfully',
      timestamp: new Date().toISOString(),
    });
  }
);

/**
 * GET /users/:id
 * Internal key (chat-service) hoặc JWT user (qua Gateway).
 * Chỉ trả email/phone khi request là nội bộ.
 */
router.get('/:id', internalOrUser, async (req: AuthReq, res: Response) => {
  try {
    const user = await userService.getById(req.params.id, hasValidInternalKey(req));
    res.json(user);
  } catch (e: any) {
    res.status(404).json({ message: e.message });
  }
});

/**
 * PUT /users/me
 * Chỉ cho phép các field hồ sơ an toàn (whitelist trong service).
 */
router.put('/me', authenticate, async (req: AuthReq, res: Response) => {
  try {
    const updatedUser = await userService.updateById(req.userId!, req.body);
    res.json({
      success: true,
      data: updatedUser,
      message: 'Profile updated successfully',
      timestamp: new Date().toISOString(),
    });
  } catch (e: any) {
    res.status(400).json({
      success: false,
      message: e.message,
      timestamp: new Date().toISOString(),
    });
  }
});

export default router;
