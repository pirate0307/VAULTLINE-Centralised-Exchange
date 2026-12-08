import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { dbPool } from '../config/db.js';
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
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const userResult = await client.query(
      `INSERT INTO users (username, password_hash)
       VALUES ($1, $2)
       RETURNING id, username`,
      [credentials.username, passwordHash],
    );
    const user = userResult.rows[0];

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

    setAuthCookie(res, String(user.id));
    res.status(201).json({
      success: true,
      user: { id: user.id, username: user.username },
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
      `SELECT id, username, password_hash
       FROM users
       WHERE username = $1`,
      [credentials.username],
    );
    const user = userResult.rows[0];
    if (!user || !(await bcrypt.compare(credentials.password, user.password_hash))) {
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    setAuthCookie(res, String(user.id));
    res.status(200).json({
      success: true,
      user: { id: user.id, username: user.username },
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
      'SELECT id, username FROM users WHERE id = $1',
      [userId],
    );
    const user = userResult.rows[0];
    if (!user) {
      clearAuthCookie(res);
      res.status(401).json({ error: 'Account no longer exists' });
      return;
    }
    res.status(200).json({ user: { id: user.id, username: user.username } });
  } catch (error) {
    console.error('Failed to load authenticated user:', error);
    res.status(500).json({ error: 'Unable to load account' });
  }
});

router.post('/logout', (_req: Request, res: Response): void => {
  clearAuthCookie(res);
  res.status(200).json({ success: true });
});

export default router;
