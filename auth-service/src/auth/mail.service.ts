import nodemailer from 'nodemailer';

interface SendOtpEmailOptions {
  to: string;
  otp: string;
  title?: string;
  purpose?: string;
}

export class MailDeliveryError extends Error {
  readonly statusCode = 503;
}

function getMailConfig() {
  const host = (process.env.SMTP_HOST || process.env.MAIL_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || process.env.MAIL_PORT || 587);
  const user = (process.env.SMTP_USER || process.env.MAIL_USER || '').trim();
  const rawPass = process.env.SMTP_PASS || process.env.MAIL_PASS || '';
  // Google displays app passwords in groups separated by spaces.
  const pass = host.toLowerCase() === 'smtp.gmail.com' ? rawPass.replace(/\s/g, '') : rawPass;

  if (!host || !user || !pass.trim()) {
    console.error('[MailService] Missing SMTP_HOST, SMTP_USER or SMTP_PASS (MAIL_* aliases are also supported).');
    throw new MailDeliveryError('Dịch vụ gửi email chưa được cấu hình. Vui lòng liên hệ quản trị viên.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('[MailService] SMTP_PORT must be a valid port number.');
    throw new MailDeliveryError('Cấu hình dịch vụ gửi email không hợp lệ. Vui lòng liên hệ quản trị viên.');
  }

  return { host, port, user, pass };
}

export async function sendOtpEmail({
  to,
  otp,
  title = 'Mã xác thực Zalo Web',
  purpose = 'xác thực tài khoản',
}: SendOtpEmailOptions): Promise<boolean> {
  const { host, port, user, pass } = getMailConfig();

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 24px; border: 1px solid #E5E7EB; border-radius: 12px; background-color: #FFFFFF;">
      <div style="text-align: center; margin-bottom: 20px;">
        <h2 style="color: #0068FF; margin: 0; font-size: 26px; font-weight: bold;">Zalo Web</h2>
      </div>
      <div style="background-color: #F8FAFC; border-radius: 8px; padding: 20px; text-align: center; margin-bottom: 20px;">
        <p style="color: #475569; font-size: 14px; margin: 0 0 12px 0;">Mã OTP của bạn để ${purpose} là:</p>
        <div style="font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #0068FF; margin: 10px 0;">${otp}</div>
        <p style="color: #94A3B8; font-size: 12px; margin: 12px 0 0 0;">Mã có hiệu lực trong vòng 5 phút. Vui lòng không chia sẻ mã này với bất kỳ ai.</p>
      </div>
      <p style="color: #64748B; font-size: 12px; text-align: center; margin: 0;">Nếu bạn không yêu cầu mã này, vui lòng bỏ qua email.</p>
    </div>
  `;

  try {
    const mailer = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      connectionTimeout: 5000,
      greetingTimeout: 5000,
      socketTimeout: 10000,
    });
    const fromAddress = process.env.SMTP_FROM || process.env.MAIL_FROM || { name: 'Zalo Web', address: user };
    const result = await mailer.sendMail({
      from: fromAddress,
      to,
      subject: `[Zalo Web] ${title}`,
      text: `Mã OTP của bạn để ${purpose} là: ${otp}. Mã có hiệu lực trong 5 phút. Vui lòng không chia sẻ mã này với bất kỳ ai.`,
      html,
    });
    if (!result.accepted?.length) {
      throw new Error('SMTP server did not accept the recipient');
    }
    return true;
  } catch (error) {
    const smtpError = error as { code?: string; responseCode?: number };
    console.error('[MailService] SMTP delivery failed:', {
      code: smtpError.code,
      responseCode: smtpError.responseCode,
    });
    throw new MailDeliveryError('Không thể gửi mã OTP qua email lúc này. Vui lòng thử lại sau.');
  }
}
