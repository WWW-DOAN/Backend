import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { randomInt } from 'crypto';
import jwt from 'jsonwebtoken';
import { AppDataSource, User, RefreshToken } from '../db';
import { config } from '../config';
import { cacheGet, cacheSet, cacheDelete, cacheTtl } from '../redis';
import { publishUserCreated } from '../rabbitmq';
import { sendOtpEmail } from './mail.service';

function safeCompareCode(expected: string, input: string): boolean {
  const a = crypto.createHash('sha256').update(String(expected ?? '')).digest();
  const b = crypto.createHash('sha256').update(String(input ?? '')).digest();
  return crypto.timingSafeEqual(a, b);
}

const userRepo = () => AppDataSource.getRepository(User);
const tokenRepo = () => AppDataSource.getRepository(RefreshToken);

const OTP_TTL_SECONDS = 300; // 5 minutes
const OTP_COOLDOWN_SECONDS = 60; // 60 seconds
const MAX_VERIFY_ATTEMPTS = 5;

interface OtpRecord {
  code: string;
  attempts: number;
}

export interface PendingRegisterData {
  username?: string;
  email: string;
  password: string;
  displayName: string;
  dateOfBirth?: string;
  gender?: string;
  bio?: string;
  phone?: string;
}

function generateOtp(): string {
  return randomInt(100000, 1000000).toString();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * 1. ĐĂNG KÝ VỚI OTP
 */
export async function sendRegistrationOtp(data: PendingRegisterData) {
  const email = normalizeEmail(data.email);

  // Kiểm tra trùng Email
  const existingEmail = await userRepo().findOneBy({ email });
  if (existingEmail) {
    throw new Error('Email đã được sử dụng');
  }

  // Tạo hoặc kiểm tra Username
  let username = data.username?.trim();
  if (!username) {
    username = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '');
  }

  // Đảm bảo username không trùng
  let finalUsername = username;
  let counter = 1;
  while (await userRepo().findOneBy({ username: finalUsername })) {
    finalUsername = `${username}${counter}`;
    counter++;
  }

  // Kiểm tra cooldown gửi lại
  const cooldownKey = `auth:reg:cd:${email}`;
  const cdTtl = await cacheTtl(cooldownKey);
  if (cdTtl > 0) {
    throw new Error(`Vui lòng đợi ${cdTtl} giây trước khi yêu cầu gửi lại mã`);
  }

  // Lưu thông tin đăng ký tạm vào Redis (TTL 10 phút)
  const pendingToSave = {
    ...data,
    email,
    username: finalUsername,
  };
  await cacheSet(`auth:reg:data:${email}`, pendingToSave, 600);

  // Sinh OTP và lưu vào Redis
  const otp = generateOtp();
  await cacheSet(`auth:reg:otp:${email}`, { code: otp, attempts: 0 }, OTP_TTL_SECONDS);
  await cacheSet(cooldownKey, '1', OTP_COOLDOWN_SECONDS);

  try {
    await sendOtpEmail({
      to: email,
      otp,
      title: 'Xác thực tài khoản Zalo Web',
      purpose: 'hoàn tất đăng ký tài khoản Zalo Web',
    });
  } catch (error) {
    await cacheDelete(`auth:reg:otp:${email}`);
    await cacheDelete(`auth:reg:data:${email}`);
    await cacheDelete(cooldownKey);
    throw error;
  }

  return {
    success: true,
    message: 'Mã xác thực đã được gửi đến email của bạn',
    email,
    username: finalUsername,
    cooldown: OTP_COOLDOWN_SECONDS,
    expiresIn: OTP_TTL_SECONDS,
  };
}

export async function verifyRegistrationOtp(emailRaw: string, inputOtp: string) {
  const email = normalizeEmail(emailRaw);
  const otpKey = `auth:reg:otp:${email}`;
  const record = await cacheGet<OtpRecord>(otpKey);

  if (!record) {
    throw new Error('Mã xác thực đã hết hạn hoặc không tồn tại. Vui lòng yêu cầu mã mới.');
  }

  if (!safeCompareCode(record.code, inputOtp.trim())) {
    record.attempts += 1;
    if (record.attempts >= MAX_VERIFY_ATTEMPTS) {
      await cacheDelete(otpKey);
      throw new Error('Bạn đã nhập sai mã xác thực quá 5 lần. Vui lòng gửi lại mã mới.');
    }
    await cacheSet(otpKey, record, OTP_TTL_SECONDS);
    throw new Error(`Mã xác thực không chính xác. Còn lại ${MAX_VERIFY_ATTEMPTS - record.attempts} lần thử.`);
  }

  // Lấy dữ liệu tạm
  const pendingData = await cacheGet<PendingRegisterData>(`auth:reg:data:${email}`);
  if (!pendingData) {
    throw new Error('Thông tin đăng ký đã hết hạn. Vui lòng nhập lại thông tin.');
  }

  // Double check trùng lặp lần cuối trước khi ghi DB
  if (await userRepo().findOneBy({ email })) {
    throw new Error('Email đã được sử dụng');
  }
  if (await userRepo().findOneBy({ username: pendingData.username })) {
    throw new Error('Tên đăng nhập đã được sử dụng');
  }

  let parsedDateOfBirth: Date | undefined;
  if (pendingData.dateOfBirth) {
    const d = new Date(pendingData.dateOfBirth);
    if (!isNaN(d.getTime())) {
      parsedDateOfBirth = new Date(d.toISOString().split('T')[0]);
    }
  }

  // Tạo User chính thức
  const user = userRepo().create({
    username: pendingData.username!,
    email,
    displayName: pendingData.displayName.trim(),
    dateOfBirth: parsedDateOfBirth,
    gender: pendingData.gender,
    bio: pendingData.bio,
    phone: pendingData.phone,
    passwordHash: await bcrypt.hash(pendingData.password, 10),
    isActive: true,
  });

  const saved = await userRepo().save(user);

  // Xóa các key tạm trong Redis
  await cacheDelete(otpKey);
  await cacheDelete(`auth:reg:data:${email}`);
  await cacheDelete(`auth:reg:cd:${email}`);

  // Publish sự kiện user created qua RabbitMQ
  publishUserCreated({
    id: saved.id,
    username: saved.username,
    displayName: saved.displayName,
    avatarUrl: saved.avatarUrl,
    email: saved.email,
    isActive: saved.isActive,
    bio: saved.bio,
    gender: saved.gender,
    phone: saved.phone,
  }).catch(() => {});

  // Ký token và tự động đăng nhập
  const payload = { sub: saved.id, email: saved.email };
  const accessToken = jwt.sign(payload, config.jwt.secret, { expiresIn: config.jwt.expiresIn as any });
  const refreshToken = jwt.sign(payload, config.jwt.refreshSecret, { expiresIn: config.jwt.refreshExpiresIn as any });

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);
  await tokenRepo().save(tokenRepo().create({ userId: saved.id, token: refreshToken, expiresAt }));

  const { passwordHash: _, ...userSafe } = saved;
  return {
    accessToken,
    refreshToken,
    user: userSafe,
    message: 'Đăng ký tài khoản thành công',
  };
}

/**
 * 2. ĐĂNG NHẬP KHÔNG CẦN MẬT KHẨU BẰNG OTP (Passwordless Login)
 */
export async function sendLoginOtp(emailRaw: string) {
  const email = normalizeEmail(emailRaw);

  const user = await userRepo().findOneBy({ email });
  if (!user || !user.isActive) {
    throw new Error('Tài khoản không tồn tại hoặc đã bị khóa');
  }

  const cooldownKey = `auth:login:cd:${email}`;
  const cdTtl = await cacheTtl(cooldownKey);
  if (cdTtl > 0) {
    throw new Error(`Vui lòng đợi ${cdTtl} giây trước khi yêu cầu gửi lại mã`);
  }

  const otp = generateOtp();
  await cacheSet(`auth:login:otp:${email}`, { code: otp, attempts: 0 }, OTP_TTL_SECONDS);
  await cacheSet(cooldownKey, '1', OTP_COOLDOWN_SECONDS);

  try {
    await sendOtpEmail({
      to: email,
      otp,
      title: 'Mã đăng nhập Zalo Web',
      purpose: 'đăng nhập vào Zalo Web',
    });
  } catch (error) {
    await cacheDelete(`auth:login:otp:${email}`);
    await cacheDelete(cooldownKey);
    throw error;
  }

  return {
    success: true,
    message: 'Mã đăng nhập đã được gửi đến email của bạn',
    email,
    cooldown: OTP_COOLDOWN_SECONDS,
    expiresIn: OTP_TTL_SECONDS,
  };
}

export async function verifyLoginOtp(emailRaw: string, inputOtp: string) {
  const email = normalizeEmail(emailRaw);
  const otpKey = `auth:login:otp:${email}`;
  const record = await cacheGet<OtpRecord>(otpKey);

  if (!record) {
    throw new Error('Mã xác thực đã hết hạn hoặc không tồn tại. Vui lòng yêu cầu mã mới.');
  }

  if (!safeCompareCode(record.code, inputOtp.trim())) {
    record.attempts += 1;
    if (record.attempts >= MAX_VERIFY_ATTEMPTS) {
      await cacheDelete(otpKey);
      throw new Error('Bạn đã nhập sai mã xác thực quá 5 lần. Vui lòng gửi lại mã mới.');
    }
    await cacheSet(otpKey, record, OTP_TTL_SECONDS);
    throw new Error(`Mã xác thực không chính xác. Còn lại ${MAX_VERIFY_ATTEMPTS - record.attempts} lần thử.`);
  }

  const user = await userRepo().findOneBy({ email });
  if (!user || !user.isActive) {
    throw new Error('Tài khoản không tồn tại hoặc đã bị khóa');
  }

  await cacheDelete(otpKey);
  await cacheDelete(`auth:login:cd:${email}`);

  // Cấp JWT tokens
  const payload = { sub: user.id, email: user.email };
  const accessToken = jwt.sign(payload, config.jwt.secret, { expiresIn: config.jwt.expiresIn as any });
  const refreshToken = jwt.sign(payload, config.jwt.refreshSecret, { expiresIn: config.jwt.refreshExpiresIn as any });

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);
  await tokenRepo().save(tokenRepo().create({ userId: user.id, token: refreshToken, expiresAt }));

  const { passwordHash: _, ...userSafe } = user;
  return {
    accessToken,
    refreshToken,
    user: userSafe,
    message: 'Đăng nhập thành công',
  };
}

/**
 * 3. QUÊN MẬT KHẨU VỚI OTP
 */
export async function sendForgotPasswordOtp(emailRaw: string) {
  const email = normalizeEmail(emailRaw);

  const user = await userRepo().findOneBy({ email });
  if (!user || !user.isActive) {
    throw new Error('Email chưa được đăng ký trong hệ thống');
  }

  const cooldownKey = `auth:forgot:cd:${email}`;
  const cdTtl = await cacheTtl(cooldownKey);
  if (cdTtl > 0) {
    throw new Error(`Vui lòng đợi ${cdTtl} giây trước khi yêu cầu gửi lại mã`);
  }

  const otp = generateOtp();
  await cacheSet(`auth:forgot:otp:${email}`, { code: otp, attempts: 0 }, OTP_TTL_SECONDS);
  await cacheSet(cooldownKey, '1', OTP_COOLDOWN_SECONDS);

  try {
    await sendOtpEmail({
      to: email,
      otp,
      title: 'Khôi phục mật khẩu Zalo Web',
      purpose: 'đặt lại mật khẩu tài khoản Zalo Web',
    });
  } catch (error) {
    await cacheDelete(`auth:forgot:otp:${email}`);
    await cacheDelete(cooldownKey);
    throw error;
  }

  return {
    success: true,
    message: 'Mã xác thực đặt lại mật khẩu đã được gửi đến email của bạn',
    email,
    cooldown: OTP_COOLDOWN_SECONDS,
    expiresIn: OTP_TTL_SECONDS,
  };
}

export async function resetPasswordWithOtp(emailRaw: string, inputOtp: string, newPassword: string) {
  const email = normalizeEmail(emailRaw);

  if (!newPassword || newPassword.length < 6) {
    throw new Error('Mật khẩu mới phải có tối thiểu 6 ký tự');
  }

  const otpKey = `auth:forgot:otp:${email}`;
  const record = await cacheGet<OtpRecord>(otpKey);

  if (!record) {
    throw new Error('Mã xác thực đã hết hạn hoặc không tồn tại. Vui lòng yêu cầu mã mới.');
  }

  if (!safeCompareCode(record.code, inputOtp.trim())) {
    record.attempts += 1;
    if (record.attempts >= MAX_VERIFY_ATTEMPTS) {
      await cacheDelete(otpKey);
      throw new Error('Bạn đã nhập sai mã xác thực quá 5 lần. Vui lòng gửi lại mã mới.');
    }
    await cacheSet(otpKey, record, OTP_TTL_SECONDS);
    throw new Error(`Mã xác thực không chính xác. Còn lại ${MAX_VERIFY_ATTEMPTS - record.attempts} lần thử.`);
  }

  const user = await userRepo().findOneBy({ email });
  if (!user || !user.isActive) {
    throw new Error('Tài khoản không tồn tại hoặc đã bị khóa');
  }

  // Cập nhật mật khẩu mới
  user.passwordHash = await bcrypt.hash(newPassword, 10);
  await userRepo().save(user);

  // Thu hồi các refresh token cũ
  await tokenRepo().delete({ userId: user.id });

  // Xóa OTP
  await cacheDelete(otpKey);
  await cacheDelete(`auth:forgot:cd:${email}`);

  return {
    success: true,
    message: 'Đặt lại mật khẩu thành công. Vui lòng đăng nhập lại.',
  };
}
