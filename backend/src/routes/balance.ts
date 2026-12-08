import { Router, type Request, type Response } from 'express';
import Big from 'big.js';
import { z } from 'zod';
import { confirmAccountPassword } from '../auth/confirm-password.js';
import { dbPool } from '../config/db.js';
import {
  getAuthenticatedUserId,
  requireAuth,
} from '../middleware/auth.js';

const transferSchema = z.object({
  symbol: z.string().trim().min(1).max(10).transform((symbol) => symbol.toUpperCase()),
  amount: z.string().trim().refine(
    (value) => /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && new Big(value).gt(0) && new Big(value).lte('1000000000'),
    'Enter a positive amount up to 1,000,000,000',
  ),
});

const router = Router();

router.get('/', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthenticatedUserId(res);
    const result = await dbPool.query(
      `SELECT
         s.id AS "assetId",
         s.symbol,
         s.title AS name,
         b.total_amount AS "totalAmount",
         b.locked_amount AS "lockedAmount",
         b.total_amount - b.locked_amount AS available
       FROM balances b
       JOIN stocks s ON s.id = b.asset_id
       WHERE b.user_id = $1
       ORDER BY s.symbol`,
      [userId],
    );

    res.status(200).json({ success: true, balances: result.rows });
  } catch (error) {
    console.error('Error fetching authenticated user balances:', error);
    res.status(500).json({ error: 'Unable to fetch balances' });
  }
});

async function transfer(
  req: Request,
  res: Response,
  direction: 'DEPOSIT' | 'WITHDRAW',
): Promise<void> {
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid transfer' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (
    direction === 'WITHDRAW' &&
    !(await confirmAccountPassword(res, userId, req.body?.password))
  ) {
    return;
  }
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const assetResult = await client.query(
      'SELECT id FROM stocks WHERE symbol = $1',
      [parsed.data.symbol],
    );
    const asset = assetResult.rows[0] as { id: number } | undefined;
    if (!asset) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Asset not found' });
      return;
    }
    await client.query(
      `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
       VALUES ($1, $2, 0, 0)
       ON CONFLICT (user_id, asset_id) DO NOTHING`,
      [userId, asset.id],
    );
    const updated = await client.query(
      direction === 'DEPOSIT'
        ? `UPDATE balances
           SET total_amount = total_amount + $3
           WHERE user_id = $1 AND asset_id = $2
           RETURNING total_amount AS "totalAmount", locked_amount AS "lockedAmount"`
        : `UPDATE balances
           SET total_amount = total_amount - $3
           WHERE user_id = $1 AND asset_id = $2
             AND total_amount - locked_amount >= $3
           RETURNING total_amount AS "totalAmount", locked_amount AS "lockedAmount"`,
      [userId, asset.id, parsed.data.amount],
    );
    if (!updated.rows[0]) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Amount exceeds the available balance' });
      return;
    }
    await client.query(
      `INSERT INTO wallet_transfers (user_id, asset_id, direction, amount)
       VALUES ($1, $2, $3, $4)`,
      [userId, asset.id, direction, parsed.data.amount],
    );
    await client.query('COMMIT');
    res.status(200).json({ success: true, balance: updated.rows[0] });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Paper transfer failed:', error);
    res.status(500).json({ error: 'Unable to update the paper balance' });
  } finally {
    client.release();
  }
}

router.post('/deposit', requireAuth, (req, res) => {
  void transfer(req, res, 'DEPOSIT');
});

router.post('/withdraw', requireAuth, (req, res) => {
  void transfer(req, res, 'WITHDRAW');
});

export default router;
