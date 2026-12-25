import { describe, expect, it } from 'vitest';
import { parseActionUrlToView, urlBase64ToUint8Array } from './web-push';

describe('web-push helpers', () => {
  it('converts base64url VAPID key to Uint8Array accurately', () => {
    const bytes = urlBase64ToUint8Array('SGVsbG8td29ybGRf');
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytes.slice(0, 5))).toEqual([72, 101, 108, 108, 111]);
    expect(bytes[5]).toBe(45);
    expect(bytes[11]).toBe(95);
  });

  it('maps safe notification actionUrls to application views', () => {
    expect(parseActionUrlToView('#tasks')).toBe('tasks');
    expect(parseActionUrlToView('/#calendar')).toBe('calendar');
    expect(parseActionUrlToView('#admin/overview')).toBe('admin');
    expect(parseActionUrlToView('/study-rooms')).toBe('study-rooms');
    expect(parseActionUrlToView('#notifications')).toBe('notifications');
  });

  it('rejects unknown or unsafe actionUrls', () => {
    expect(parseActionUrlToView('javascript:alert(1)')).toBeNull();
    expect(parseActionUrlToView('https://evil.example')).toBeNull();
    expect(parseActionUrlToView('')).toBeNull();
    expect(parseActionUrlToView(null)).toBeNull();
  });
});
