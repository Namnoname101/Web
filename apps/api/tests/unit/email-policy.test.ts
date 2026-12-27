import { describe, expect, it } from 'vitest';
import {
  assertGmailEmail,
  getEmailDomain,
  isGmailAddress,
  isSchoolOrEduDomain,
} from '../../src/lib/email-policy.js';
import { ApiError } from '../../src/lib/errors.js';

describe('email policy helpers', () => {
  it('extracts normalized domain for single-@ emails only', () => {
    expect(getEmailDomain('  Alice@Gmail.COM ')).toBe('gmail.com');
    expect(getEmailDomain('no-at-sign')).toBe('');
    expect(getEmailDomain('a@b@gmail.com')).toBe('');
  });

  it('validates Gmail addresses strictly', () => {
    expect(isGmailAddress('student@gmail.com')).toBe(true);
    expect(isGmailAddress('  Student.UED+1@GMAIL.COM  ')).toBe(true);
    expect(isGmailAddress('@gmail.com')).toBe(false);
    expect(isGmailAddress('a@b@gmail.com')).toBe(false);
    expect(isGmailAddress('student@ued.udn.vn')).toBe(false);
    expect(isGmailAddress('student@gmail.com.evil.com')).toBe(false);
    expect(isGmailAddress('student @gmail.com')).toBe(false);
  });

  it('detects school and edu domains', () => {
    expect(isSchoolOrEduDomain('ued.udn.vn')).toBe(true);
    expect(isSchoolOrEduDomain('sv.ued.udn.vn')).toBe(true);
    expect(isSchoolOrEduDomain('udn.vn')).toBe(true);
    expect(isSchoolOrEduDomain('dut.edu.vn')).toBe(true);
    expect(isSchoolOrEduDomain('mit.edu')).toBe(true);
    expect(isSchoolOrEduDomain('gmail.com')).toBe(false);
    expect(isSchoolOrEduDomain('yahoo.com')).toBe(false);
  });

  it('throws context-appropriate ApiError codes', () => {
    expect(() => assertGmailEmail('ok@gmail.com', 'general')).not.toThrow();
    expect(() => assertGmailEmail('ok@gmail.com', 'register')).not.toThrow();

    try {
      assertGmailEmail('sv@ued.udn.vn', 'register');
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
      expect((err as ApiError).code).toBe('EDU_EMAIL_REGISTRATION_BLOCKED');
    }

    try {
      assertGmailEmail('user@yahoo.com', 'register');
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
      expect((err as ApiError).code).toBe('GMAIL_ONLY_REGISTRATION');
    }

    try {
      assertGmailEmail('sv@ued.udn.vn', 'general');
      expect.fail('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
      expect((err as ApiError).code).toBe('GMAIL_EMAIL_REQUIRED');
    }
  });
});
