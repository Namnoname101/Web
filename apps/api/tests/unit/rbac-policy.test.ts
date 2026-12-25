import { describe, expect, it } from 'vitest';
import {
  computeUedPortalHealth,
  isEmailDomainAllowed,
  normalizeAllowedDomains,
  recordUedPortalFailure,
  recordUedPortalSuccess,
  resetUedPortalCircuitForTest,
} from '../../src/modules/system/policy.service.js';
import { requireRole, requireUser } from '../../src/modules/auth/session.js';

describe('RBAC & policy helpers', () => {
  it('normalizes allowed email domains cleanly', () => {
    expect(normalizeAllowedDomains([' @UED.UDN.VN ', 'ued.udn.vn', ''])).toEqual(['ued.udn.vn']);
    expect(normalizeAllowedDomains(null)).toEqual(['ued.udn.vn']);
  });

  it('validates allowed email domains including subdomains', () => {
    expect(isEmailDomainAllowed('sv@ued.udn.vn', ['ued.udn.vn'])).toBe(true);
    expect(isEmailDomainAllowed('sv@student.ued.udn.vn', ['ued.udn.vn'])).toBe(true);
    expect(isEmailDomainAllowed('attacker@ued.udn.vn.evil.com', ['ued.udn.vn'])).toBe(false);
    expect(isEmailDomainAllowed('user@gmail.com', ['ued.udn.vn'])).toBe(false);
  });

  it('tracks UED portal circuit breaker health accurately', () => {
    resetUedPortalCircuitForTest();
    expect(computeUedPortalHealth(false).status).toBe('HEALTHY');

    // User credential mistakes must NOT trigger outage state
    recordUedPortalFailure('UED_INVALID_CREDENTIALS');
    expect(computeUedPortalHealth(false).status).toBe('HEALTHY');

    // Portal timeout pushes to DEGRADED then BLOCKED
    recordUedPortalFailure('UED_TIMEOUT');
    expect(computeUedPortalHealth(false).status).toBe('DEGRADED');
    recordUedPortalFailure('UED_TIMEOUT');
    expect(computeUedPortalHealth(false).status).toBe('BLOCKED');

    // Recovery resets health
    recordUedPortalSuccess();
    expect(computeUedPortalHealth(false).status).toBe('HEALTHY');

    // Manual admin fallback banner always reports BLOCKED
    expect(computeUedPortalHealth(true).status).toBe('BLOCKED');
  });

  it('enforces requireUser and requireRole strictly', () => {
    const noop = () => undefined;
    expect(() => requireUser({} as never, {} as never, noop)).toThrow(/AUTH_REQUIRED/);
    expect(() => requireUser({ user: { status: 'SUSPENDED' } } as never, {} as never, noop)).toThrow(/ACCOUNT_SUSPENDED/);
    expect(() => requireUser({ user: { status: 'PENDING_APPROVAL' } } as never, {} as never, noop)).toThrow(/ACCOUNT_PENDING_APPROVAL/);

    const adminOnly = requireRole('ADMIN');
    expect(() => adminOnly({ user: { role: 'STUDENT', status: 'ACTIVE' } } as never, {} as never, noop)).toThrow(expect.objectContaining({ status: 403, code: 'FORBIDDEN' }));
    expect(() => adminOnly({ user: { role: 'LECTURER', status: 'ACTIVE' } } as never, {} as never, noop)).toThrow(expect.objectContaining({ status: 403, code: 'FORBIDDEN' }));
    let allowed = false;
    adminOnly({ user: { role: 'ADMIN', status: 'ACTIVE' } } as never, {} as never, () => { allowed = true; });
    expect(allowed).toBe(true);

    const staff = requireRole('ADMIN', 'LECTURER');
    let lecturerOk = false;
    staff({ user: { role: 'LECTURER', status: 'ACTIVE' } } as never, {} as never, () => { lecturerOk = true; });
    expect(lecturerOk).toBe(true);
  });
});
