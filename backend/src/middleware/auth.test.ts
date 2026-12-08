import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearAuthCookie, setAuthCookie } from './auth.js';

const ORIGINAL_ENV = { ...process.env };

function createMockResponse() {
  return {
    cookie: vi.fn(),
    clearCookie: vi.fn(),
  } as unknown as Response & {
    cookie: ReturnType<typeof vi.fn>;
    clearCookie: ReturnType<typeof vi.fn>;
  };
}

describe('auth cookie policy', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });
  it('uses SameSite=Lax and Secure=false in development', () => {
    process.env.NODE_ENV = 'development';
    process.env.JWT_SECRET = 'test-only-secret-with-at-least-32-chars';
    delete process.env.COOKIE_SAME_SITE;
    delete process.env.COOKIE_SECURE;

    const res = createMockResponse();
    setAuthCookie(res, '42');
    clearAuthCookie(res);

    expect(res.cookie).toHaveBeenCalledWith(
      'vaultline_token',
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/',
      }),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'vaultline_token',
      expect.objectContaining({
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/',
      }),
    );
  });

  it('uses SameSite=None and Secure=true in production for cross-site Vercel/Railway auth', () => {
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'prod-only-secret-with-at-least-32-chars';
    delete process.env.COOKIE_SAME_SITE;
    delete process.env.COOKIE_SECURE;

    const res = createMockResponse();
    setAuthCookie(res, '42');
    clearAuthCookie(res);

    expect(res.cookie).toHaveBeenCalledWith(
      'vaultline_token',
      expect.any(String),
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        path: '/',
        partitioned: true,
      }),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'vaultline_token',
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        path: '/',
      }),
    );
  });
});
