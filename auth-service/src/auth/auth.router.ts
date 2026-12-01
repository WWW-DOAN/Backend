import { Router, Request, Response } from 'express';
import { body } from 'express-validator';
import { validate, authenticate, AuthReq } from '../middleware';
import * as authService from './auth.service';
import * as otpService from './otp.service';
import { MailDeliveryError } from './mail.service';

const router = Router();

/**
 * POST /auth/register/send-otp
 * @body email string
 * @body password string
 * @body displayName string
 * @body username string (optional)
 * @body phone string (optional)
 */
router.post('/register/send-otp',
  [
    body('email').isEmail().withMessage('Email không hợp lệ'),
    body('password').isLength({ min: 6 }).withMessage('Mật khẩu tối thiểu 6 ký tự'),
    body('displayName').trim().notEmpty().withMessage('Vui lòng nhập tên hiển thị'),
    body('username').optional().trim(),
    body('phone').optional().trim(),
  ],
  validate,
  async (req: Request, res: Response) => {
    try {
      const result = await otpService.sendRegistrationOtp(req.body);
      res.json(result);
    } catch (e: any) {
      res.status(e instanceof MailDeliveryError ? e.statusCode : 400).json({ message: e.message || 'Không thể gửi mã OTP' });
    }
  }
);

/**
 * POST /auth/register/verify-otp
 * @body email string
 * @body otp string
 */
router.post('/register/verify-otp',
  [
    body('email').isEmail().withMessage('Email không hợp lệ'),
    body('otp').trim().isLength({ min: 6, max: 6 }).withMessage('Mã OTP gồm 6 chữ số'),
  ],
  validate,
  async (req: Request, res: Response) => {
    try {
      const result = await otpService.verifyRegistrationOtp(req.body.email, req.body.otp);
      res.status(201).json(result);
    } catch (e: any) {
      res.status(400).json({ message: e.message || 'Xác thực OTP thất bại' });
    }
  }
);

/**
 * POST /auth/login/send-otp
 * @body email string
 */
router.post('/login/send-otp',
  [body('email').isEmail().withMessage('Email không hợp lệ')],
  validate,
  async (req: Request, res: Response) => {
    try {
      const result = await otpService.sendLoginOtp(req.body.email);
      res.json(result);
    } catch (e: any) {
      res.status(e instanceof MailDeliveryError ? e.statusCode : 400).json({ message: e.message || 'Không thể gửi mã đăng nhập' });
    }
  }
);

/**
 * POST /auth/login/verify-otp
 * @body email string
 * @body otp string
 */
router.post('/login/verify-otp',
  [
    body('email').isEmail().withMessage('Email không hợp lệ'),
    body('otp').trim().isLength({ min: 6, max: 6 }).withMessage('Mã OTP gồm 6 chữ số'),
  ],
  validate,
  async (req: Request, res: Response) => {
    try {
      const result = await otpService.verifyLoginOtp(req.body.email, req.body.otp);
      res.json(result);
    } catch (e: any) {
      res.status(400).json({ message: e.message || 'Xác thực OTP đăng nhập thất bại' });
    }
  }
);

/**
 * POST /auth/forgot-password/send-otp
 * @body email string
 */
router.post('/forgot-password/send-otp',
  [body('email').isEmail().withMessage('Email không hợp lệ')],
  validate,
  async (req: Request, res: Response) => {
    try {
      const result = await otpService.sendForgotPasswordOtp(req.body.email);
      res.json(result);
    } catch (e: any) {
      res.status(e instanceof MailDeliveryError ? e.statusCode : 400).json({ message: e.message || 'Không thể gửi mã khôi phục mật khẩu' });
    }
  }
);

/**
 * POST /auth/forgot-password/reset
 * @body email string
 * @body otp string
 * @body newPassword string
 */
router.post('/forgot-password/reset',
  [
    body('email').isEmail().withMessage('Email không hợp lệ'),
    body('otp').trim().isLength({ min: 6, max: 6 }).withMessage('Mã OTP gồm 6 chữ số'),
    body('newPassword').isLength({ min: 6 }).withMessage('Mật khẩu mới tối thiểu 6 ký tự'),
  ],
  validate,
  async (req: Request, res: Response) => {
    try {
      const result = await otpService.resetPasswordWithOtp(req.body.email, req.body.otp, req.body.newPassword);
      res.json(result);
    } catch (e: any) {
      res.status(400).json({ message: e.message || 'Đặt lại mật khẩu thất bại' });
    }
  }
);

/**
 * POST /auth/register
 * @body username string (min 3)
 * @body email    string
 * @body password string (min 6)
 * @body displayName string
 * @body dateOfBirth string (optional)
 * @body gender string (optional)
 * @body bio string (optional)
 * @body phone string (optional)
 */
router.post('/register',
  [body('username').trim().isLength({ min: 3 }), body('email').isEmail(), body('password').isLength({ min: 6 }), body('displayName').trim().notEmpty(), body('dateOfBirth').optional(), body('gender').optional(), body('bio').optional(), body('phone').optional()],
  validate,
  async (req: Request, res: Response) => {
    try {
      const { username, email, password, displayName, dateOfBirth, gender, bio, phone } = req.body;
      const parsedDateOfBirth = dateOfBirth ? new Date(dateOfBirth) : undefined;
      await authService.register(username, email, password, displayName, parsedDateOfBirth, gender, bio, phone);
      const loginResult = await authService.login(email, password);
      res.status(201).json(loginResult);
    } catch (e: any) {
      const msg = e.message || '';
      if (msg === 'Email already in use' || msg === 'Username already taken') {
        res.status(409).json({ message: msg });
      } else if (msg.includes('login') || msg.includes('password') || msg.includes('Password incorrect') || msg.includes('inactive')) {
        res.status(401).json({ message: 'Đăng ký thành công, nhưng không thể đăng nhập tự động. Vui lòng đăng nhập lại.' });
      } else {
        console.error('[Register] Unexpected error:', e);
        res.status(500).json({ message: 'Lỗi hệ thống, vui lòng thử lại sau' });
      }
    }
  }
);

/**
 * POST /auth/login
 * @body email    string
 * @body password string
 */
router.post('/login',
  [body('email').isEmail(), body('password').notEmpty()],
  validate,
  async (req: Request, res: Response) => {
    try {
      const result = await authService.login(req.body.email, req.body.password);
      res.json(result);
    } catch (e: any) { res.status(401).json({ message: e.message }); }
  }
);

// Shared by the gateway, realtime service and browser session checks.
router.get('/session', authenticate, (req: AuthReq, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ userId: req.userId, sessionId: req.sessionId });
});

/**
 * POST /auth/refresh
 * @body refreshToken string
 */
router.post('/refresh', async (req: Request, res: Response) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) { res.status(400).json({ message: 'refreshToken required' }); return; }
    res.json(await authService.refresh(refreshToken));
  } catch (e: any) { res.status(401).json({ message: e.message, code: e.code }); }
});

/**
 * POST /auth/change-password
 * @header Authorization Bearer <accessToken>
 * @body   oldPassword string
 * @body   newPassword string (min 6)
 */
router.post('/change-password',
  authenticate,
  [body('oldPassword').notEmpty(), body('newPassword').isLength({ min: 6 })],
  validate,
  async (req: AuthReq, res: Response) => {
    try {
      const result = await authService.changePassword(req.userId!, req.body.oldPassword, req.body.newPassword);
      res.json(result);
    } catch (e: any) { res.status(400).json({ message: e.message }); }
  }
);

/**
 * POST /auth/logout
 * @header Authorization Bearer <accessToken>
 * @body   refreshToken string (optional; must belong to the authenticated session)
 */
router.post('/logout', authenticate, async (req: AuthReq, res: Response) => {
  await authService.logout(req.userId!, req.sessionId!, req.body?.refreshToken);
  res.json({ message: 'Logged out' });
});

export default router;
