import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword, validatePasswordStrength } from '../../src/lib/password.js';

describe('validatePasswordStrength', () => {
  it('accepts a strong password with letters and digits', () => {
    expect(validatePasswordStrength('StrongPass123')).toEqual({ valid: true });
  });

  it('rejects a short password', () => {
    const result = validatePasswordStrength('Ab1');
    expect(result.valid).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it('rejects a password with no digit', () => {
    const result = validatePasswordStrength('abcdefgh');
    expect(result.valid).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it('rejects a password with no letter', () => {
    const result = validatePasswordStrength('12345678');
    expect(result.valid).toBe(false);
    expect(result.reason).toBeTruthy();
  });
});

describe('hashPassword', () => {
  it('produces unique salted scrypt hashes for the same password', () => {
    const first = hashPassword('StrongPass123');
    const second = hashPassword('StrongPass123');

    expect(first).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(second).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(first).not.toBe(second);
  });
});

describe('verifyPassword', () => {
  it('returns true for the correct password', () => {
    const stored = hashPassword('StrongPass123');
    expect(verifyPassword('StrongPass123', stored)).toBe(true);
  });

  it('returns false for a wrong password', () => {
    const stored = hashPassword('StrongPass123');
    expect(verifyPassword('WrongPass123', stored)).toBe(false);
  });

  it.each([
    ['malformed prefix', 'bcrypt$0123456789abcdef0123456789abcdef$deadbeef'],
    ['missing parts', 'scrypt$only-two-parts'],
    ['invalid salt length', 'scrypt$abcd$' + '0'.repeat(128)],
    ['invalid hash length', 'scrypt$' + '0'.repeat(32) + '$abcd'],
    ['non-hex characters', 'scrypt$' + 'z'.repeat(32) + '$' + 'z'.repeat(128)],
    ['garbage string', 'not-a-password-hash'],
  ])('returns false for malformed stored hash (%s)', (_label, stored) => {
    expect(verifyPassword('StrongPass123', stored)).toBe(false);
  });

  it('returns false for null, undefined, or empty stored hashes', () => {
    expect(verifyPassword('StrongPass123', null)).toBe(false);
    expect(verifyPassword('StrongPass123', undefined)).toBe(false);
    expect(verifyPassword('StrongPass123', '')).toBe(false);
  });
});
