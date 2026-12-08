import type { Response } from 'express';
import bcrypt from 'bcryptjs';
import { dbPool } from '../config/db.js';

export async function confirmAccountPassword(
  res: Response,
  userId: string,
  password: unknown,
): Promise<boolean> {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    res.status(401).json({ error: 'Re-enter your password to continue' });
    return false;
  }
  const result = await dbPool.query(
    'SELECT password_hash FROM users WHERE id = $1',
    [userId],
  );
  const hash = result.rows[0]?.password_hash as string | undefined;
  if (!hash || !(await bcrypt.compare(password, hash))) {
    res.status(401).json({ error: 'Password does not match this account' });
    return false;
  }
  return true;
}
