import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { dbPool } from '../config/db.js';
import { sendMail, smtpConfigured } from '../mail.js';
import {
  assertAuthConfigured,
  clearAuthCookie,
  getAuthenticatedUserId,
  requireAuth,
  setAuthCookie,
} from '../middleware/auth.js';

const router = Router();

const credentialsSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .transform((username) => username.toLowerCase())
    .refine(
      (username) =>
        /^[a-z0-9._-]+$/.test(username) || z.email().safeParse(username).success,
      'Use letters, numbers, periods, underscores, hyphens, or a valid email address',
    ),
  password: z.string().min(8).max(128),
});

type AccountRow = {
  id: number;
  username: string;
  email_verified: boolean;
  is_admin: boolean;
};

function parseCredentials(req: Request, res: Response) {
  const parsed = credentialsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message ?? 'Enter a valid username and a password of at least 8 characters',
      issues: parsed.error.issues.map(({ path, message }) => ({
        path: path.join('.'),
        message,
      })),
    });
    return null;
  }
  return parsed.data;
}

function isEmail(username: string): boolean {
  return z.email().safeParse(username).success;
}

function adminUsernames(): string[] {
  return (process.env.ADMIN_USERNAMES ?? '')
    .split(',')
    .map((username) => username.trim().toLowerCase())
    .filter(Boolean);
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function publicUser(user: AccountRow) {
  return {
    id: user.id,
    username: user.username,
    emailVerified: user.email_verified,
    isAdmin: user.is_admin,
  };
}

async function syncAdminFlag(user: AccountRow): Promise<AccountRow> {
  if (user.is_admin || !adminUsernames().includes(user.username)) return user;
  await dbPool.query('UPDATE users SET is_admin = TRUE WHERE id = $1', [user.id]);
  return { ...user, is_admin: true };
}

async function issueCode(
  userId: number,
  purpose: 'verify-email' | 'reset-password',
): Promise<string> {
  const code = randomBytes(4).toString('hex');
  await dbPool.query(
    `INSERT INTO auth_tokens (user_id, purpose, token_hash, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '30 minutes')`,
    [userId, purpose, hashToken(code)],
  );
  return code;
}

router.post('/register', async (req: Request, res: Response): Promise<void> => {
  const credentials = parseCredentials(req, res);
  if (!credentials) return;

  try {
    assertAuthConfigured();
  } catch (error) {
    console.error('Authentication configuration error:', error);
    res.status(500).json({ error: 'Authentication is not configured' });
    return;
  }

  const passwordHash = await bcrypt.hash(credentials.password, 12);
  const emailAccount = isEmail(credentials.username);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query(
      `INSERT INTO users (username, password_hash, email_verified, is_admin)
       VALUES ($1, $2, $3, $4)
       RETURNING id, username, email_verified, is_admin`,
      [
        credentials.username,
        passwordHash,
        !emailAccount,
        adminUsernames().includes(credentials.username),
      ],
    );
    const user = userResult.rows[0] as AccountRow;

    await client.query(
      `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
       SELECT $1, id,
         CASE symbol
           WHEN 'USDT' THEN 100000
           WHEN 'BTC' THEN 1
           WHEN 'ETH' THEN 10
           WHEN 'SOL' THEN 100
           WHEN 'XRP' THEN 1000
           WHEN 'BNB' THEN 10
           ELSE 0
         END,
         0
       FROM stocks
       ON CONFLICT (user_id, asset_id) DO NOTHING`,
      [user.id],
    );
    await client.query('COMMIT');

    let verificationCode: string | undefined;
    if (emailAccount) {
      verificationCode = await issueCode(user.id, 'verify-email');
      const delivered = await sendMail(
        user.username,
        'Verify your VAULTLINE account',
        `Your VAULTLINE verification code is ${verificationCode}. It expires in 30 minutes.`,
      );
      if (delivered) verificationCode = undefined;
    }

    const token = setAuthCookie(res, String(user.id));
    res.status(201).json({
      success: true,
      token,
      user: publicUser(user),
      ...(verificationCode ? { verificationCode } : {}),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === '23505'
    ) {
      res.status(409).json({ error: 'Username is already registered' });
      return;
    }
    console.error('Registration failed:', error);
    res.status(500).json({ error: 'Unable to register account' });
  } finally {
    client.release();
  }
});

router.post('/login', async (req: Request, res: Response): Promise<void> => {
  const credentials = parseCredentials(req, res);
  if (!credentials) return;

  try {
    assertAuthConfigured();
    const userResult = await dbPool.query(
      `SELECT id, username, password_hash, email_verified, is_admin
       FROM users
       WHERE username = $1`,
      [credentials.username],
    );
    const user = userResult.rows[0] as (AccountRow & { password_hash: string }) | undefined;
    if (!user || !(await bcrypt.compare(credentials.password, user.password_hash))) {
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    const account = await syncAdminFlag(user);
    const token = setAuthCookie(res, String(account.id));
    res.status(200).json({
      success: true,
      token,
      user: publicUser(account),
    });
  } catch (error) {
    console.error('Login failed:', error);
    res.status(500).json({ error: 'Unable to sign in' });
  }
});

router.get('/me', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthenticatedUserId(res);
    const userResult = await dbPool.query(
      'SELECT id, username, email_verified, is_admin FROM users WHERE id = $1',
      [userId],
    );
    const user = userResult.rows[0] as AccountRow | undefined;
    if (!user) {
      clearAuthCookie(res);
      res.status(401).json({ error: 'Account no longer exists' });
      return;
    }
    const account = await syncAdminFlag(user);
    res.status(200).json({ user: publicUser(account) });
  } catch (error) {
    console.error('Failed to load authenticated user:', error);
    res.status(500).json({ error: 'Unable to load account' });
  }
});

router.post('/verify/request', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthenticatedUserId(res);
    const userResult = await dbPool.query(
      'SELECT id, username, email_verified FROM users WHERE id = $1',
      [userId],
    );
    const user = userResult.rows[0] as { id: number; username: string; email_verified: boolean } | undefined;
    if (!user) {
      res.status(401).json({ error: 'Account no longer exists' });
      return;
    }
    if (user.email_verified || !isEmail(user.username)) {
      res.status(200).json({ success: true, emailVerified: true });
      return;
    }
    const verificationCode = await issueCode(user.id, 'verify-email');
    const delivered = await sendMail(
      user.username,
      'Verify your VAULTLINE account',
      `Your VAULTLINE verification code is ${verificationCode}. It expires in 30 minutes.`,
    );
    res.status(200).json({
      success: true,
      delivery: delivered ? 'email' : 'shown',
      ...(delivered ? {} : { verificationCode }),
    });
  } catch (error) {
    console.error('Verification request failed:', error);
    res.status(500).json({ error: 'Unable to create a verification code' });
  }
});

router.post('/verify', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const parsed = z.object({ code: z.string().trim().min(6).max(64) }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter the verification code' });
    return;
  }
  const client = await dbPool.connect();
  try {
    const userId = getAuthenticatedUserId(res);
    await client.query('BEGIN');
    const tokenResult = await client.query(
      `UPDATE auth_tokens
       SET used_at = NOW()
       WHERE user_id = $1
         AND purpose = 'verify-email'
         AND token_hash = $2
         AND used_at IS NULL
         AND expires_at > NOW()
       RETURNING id`,
      [userId, hashToken(parsed.data.code)],
    );
    if (!tokenResult.rows[0]) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Verification code is invalid or expired' });
      return;
    }
    const userResult = await client.query(
      `UPDATE users
       SET email_verified = TRUE
       WHERE id = $1
       RETURNING id, username, email_verified, is_admin`,
      [userId],
    );
    await client.query('COMMIT');
    res.status(200).json({ success: true, user: publicUser(userResult.rows[0] as AccountRow) });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Email verification failed:', error);
    res.status(500).json({ error: 'Unable to verify the account' });
  } finally {
    client.release();
  }
});

router.post('/password', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const parsed = z.object({
    currentPassword: z.string().min(8).max(128),
    newPassword: z.string().min(8).max(128),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter your current password and a new password of at least 8 characters' });
    return;
  }
  try {
    const userId = getAuthenticatedUserId(res);
    const userResult = await dbPool.query(
      'SELECT password_hash FROM users WHERE id = $1',
      [userId],
    );
    const user = userResult.rows[0] as { password_hash: string } | undefined;
    if (!user || !(await bcrypt.compare(parsed.data.currentPassword, user.password_hash))) {
      res.status(401).json({ error: 'Current password is incorrect' });
      return;
    }
    const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
    await dbPool.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, passwordHash]);
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Password change failed:', error);
    res.status(500).json({ error: 'Unable to change password' });
  }
});

router.post('/forgot', async (req: Request, res: Response): Promise<void> => {
  const parsed = z.object({
    username: z.string().trim().min(3).max(254).transform((username) => username.toLowerCase()),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter the email or username for the account' });
    return;
  }
  if (!smtpConfigured()) {
    res.status(503).json({
      error: 'Password reset email is not configured. Sign in to change your password, or ask an operator.',
    });
    return;
  }
  try {
    const userResult = await dbPool.query(
      'SELECT id, username FROM users WHERE username = $1',
      [parsed.data.username],
    );
    const user = userResult.rows[0] as { id: number; username: string } | undefined;
    if (user && isEmail(user.username)) {
      const code = await issueCode(user.id, 'reset-password');
      const delivered = await sendMail(
        user.username,
        'Reset your VAULTLINE password',
        `Your VAULTLINE password reset code is ${code}. It expires in 30 minutes. If you did not request this, ignore the email.`,
      );
      if (!delivered) {
        await dbPool.query(
          `UPDATE auth_tokens SET used_at = NOW()
           WHERE user_id = $1 AND purpose = 'reset-password' AND token_hash = $2`,
          [user.id, hashToken(code)],
        );
      }
    }
    res.status(200).json({
      success: true,
      message: 'If that email is registered, a reset code has been sent.',
    });
  } catch (error) {
    console.error('Password reset request failed:', error);
    res.status(500).json({ error: 'Unable to start a password reset' });
  }
});

router.post('/reset', async (req: Request, res: Response): Promise<void> => {
  const parsed = z.object({
    username: z.string().trim().min(3).max(254).transform((username) => username.toLowerCase()),
    code: z.string().trim().min(6).max(64),
    newPassword: z.string().min(8).max(128),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Enter the account, reset code, and a new password' });
    return;
  }
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query(
      'SELECT id FROM users WHERE username = $1',
      [parsed.data.username],
    );
    const user = userResult.rows[0] as { id: number } | undefined;
    if (!user) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Reset code is invalid or expired' });
      return;
    }
    const tokenResult = await client.query(
      `UPDATE auth_tokens
       SET used_at = NOW()
       WHERE user_id = $1
         AND purpose = 'reset-password'
         AND token_hash = $2
         AND used_at IS NULL
         AND expires_at > NOW()
       RETURNING id`,
      [user.id, hashToken(parsed.data.code)],
    );
    if (!tokenResult.rows[0]) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Reset code is invalid or expired' });
      return;
    }
    const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
    await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, passwordHash]);
    await client.query('COMMIT');
    res.status(200).json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Password reset failed:', error);
    res.status(500).json({ error: 'Unable to reset password' });
  } finally {
    client.release();
  }
});

router.post('/logout', (_req: Request, res: Response): void => {
  clearAuthCookie(res);
  res.status(200).json({ success: true });
});

export default router;
