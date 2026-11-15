import nodemailer from 'nodemailer';

interface SendOtpEmailOptions {
  to: string;
  otp: string;
  title?: string;
  purpose?: string;
}

let transporter: any = null;

function getMailTransporter(): any {
  if (transporter) return transporter;

  const host = process.env.SMTP_HOST || process.env.MAIL_HOST;
  const port = Number(process.env.SMTP_PORT || process.env.MAIL_PORT) || 587;
  const user = process.env.SMTP_USER || process.env.MAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.MAIL_PASS;

  if (host && user && pass) {
    try {
      transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
      });
      return transporter;
    } catch (err) {
      console.error('[MailService] Failed to create nodemailer transporter:', err);
      return null;
    }
  }

  return null;
}

export async function sendOtpEmail({
  to,
  otp,
  title = 'Mã xác thực Zalo Web',
  purpose = 'xác thực tài khoản',
}: SendOtpEmailOptions): Promise<boolean> {
  // Always log OTP prominently in console for easy development & testing
  console.log('\n╔══════════════════════════════════════════════════════════╗');
  console.log(`║ [AUTH OTP] Mã xác thực cho ${to.padEnd(28)} ║`);
  console.log(`║ OTP CODE: ${otp}                                         ║`);
  console.log(`║ Mục đích: ${purpose.padEnd(46)} ║`);
  console.log('╚══════════════════════════════════════════════════════════╝\n');

  const mailer = getMailTransporter();
  if (!mailer) {
    return true;
  }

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
    const fromAddress = process.env.SMTP_FROM || process.env.MAIL_FROM || '"Zalo Web" <no-reply@zalo-web.local>';
    await mailer.sendMail({
      from: fromAddress,
      to,
      subject: `[Zalo Web] ${otp} là mã xác thực của bạn`,
      html,
    });
    return true;
  } catch (error) {
    console.error('[MailService] Error sending email via SMTP:', error);
    return true; // Still allow flow so user can use the logged OTP in dev
  }
}
