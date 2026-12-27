import { ApiError } from './errors.js';

export function getEmailDomain(email: string): string {
  const normalized = email.trim().toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex <= 0 || atIndex !== normalized.indexOf('@')) return '';
  return normalized.slice(atIndex + 1);
}

export function isGmailAddress(email: string): boolean {
  const normalized = email.trim().toLowerCase();
  if (!normalized || /\s/.test(normalized)) return false;
  const atIndex = normalized.indexOf('@');
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf('@')) return false;
  return normalized.slice(atIndex + 1) === 'gmail.com';
}

export function isSchoolOrEduDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase().replace(/^@/, '');
  return normalized === 'ued.udn.vn'
    || normalized.endsWith('.ued.udn.vn')
    || normalized === 'udn.vn'
    || normalized.endsWith('.udn.vn')
    || normalized === 'edu.vn'
    || normalized.endsWith('.edu.vn')
    || normalized === 'edu'
    || normalized.endsWith('.edu');
}

export function assertGmailEmail(email: string, context: 'register' | 'general' = 'general'): void {
  if (isGmailAddress(email)) return;
  if (context === 'register') {
    const domain = getEmailDomain(email);
    if (isSchoolOrEduDomain(domain)) {
      throw new ApiError(
        400,
        'EDU_EMAIL_REGISTRATION_BLOCKED',
        'Không cho phép đăng ký nội bộ bằng email trường (.edu / @ued.udn.vn). Vui lòng dùng "Tiếp tục bằng tài khoản UED" hoặc "Microsoft (Email trường)", hoặc đăng ký bằng @gmail.com.',
      );
    }
    throw new ApiError(
      400,
      'GMAIL_ONLY_REGISTRATION',
      'Đăng ký tài khoản mới chỉ hỗ trợ địa chỉ @gmail.com.',
    );
  }
  throw new ApiError(
    400,
    'GMAIL_EMAIL_REQUIRED',
    'Email sử dụng trên hệ thống phải là địa chỉ @gmail.com.',
  );
}
