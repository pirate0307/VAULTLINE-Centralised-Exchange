import { randomBytes } from 'node:crypto';
import { dbPool } from '../config/db.js';

let ready = false;

export function createPublicId(): string {
  return randomBytes(4).toString('hex').toUpperCase();
}

export async function ensureUserPublicIds(): Promise<void> {
  if (ready) return;

  await dbPool.query(
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS public_id VARCHAR(8)`,
  );
  await dbPool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS users_public_id_key ON users (public_id)`,
  );

  const missing = await dbPool.query(
    `SELECT id FROM users WHERE public_id IS NULL ORDER BY id`,
  );
  for (const row of missing.rows) {
    await assignPublicId(Number(row.id));
  }
  ready = true;
}

export async function assignPublicId(userId: number): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const publicId = createPublicId();
    try {
      const updated = await dbPool.query(
        `UPDATE users
         SET public_id = $1
         WHERE id = $2 AND public_id IS NULL
         RETURNING public_id`,
        [publicId, userId],
      );
      if (updated.rows[0]?.public_id) return String(updated.rows[0].public_id);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      continue;
    }

    const existing = await dbPool.query(
      `SELECT public_id FROM users WHERE id = $1`,
      [userId],
    );
    if (existing.rows[0]?.public_id) return String(existing.rows[0].public_id);
  }

  throw new Error(`Could not assign a public id to user ${userId}`);
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '23505'
  );
}
