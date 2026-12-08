import { Router, type Request, type Response } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { ensureUserPublicIds } from '../auth/public-id.js';
import { dbPool } from '../config/db.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';

const router = Router();

async function requireOperator(_req: Request, res: Response): Promise<string | null> {
  const userId = getAuthenticatedUserId(res);
  const result = await dbPool.query('SELECT is_admin FROM users WHERE id = $1', [userId]);
  if (!result.rows[0]?.is_admin) {
    res.status(403).json({ error: 'Operator access required' });
    return null;
  }
  return userId;
}

router.use(requireAuth);

router.get('/overview', async (req: Request, res: Response): Promise<void> => {
  if (!(await requireOperator(req, res))) return;
  try {
    await ensureUserPublicIds();
    const [users, balances, orders, markets] = await Promise.all([
      dbPool.query(
        `SELECT id, username, public_id AS "publicId", email_verified AS "emailVerified", is_admin AS "isAdmin", created_at AS "createdAt"
         FROM users
         ORDER BY id DESC
         LIMIT 100`,
      ),
      dbPool.query(
        `SELECT u.username, s.symbol, b.total_amount AS "totalAmount", b.locked_amount AS "lockedAmount"
         FROM balances b
         JOIN users u ON u.id = b.user_id
         JOIN stocks s ON s.id = b.asset_id
         WHERE b.total_amount <> 0 OR b.locked_amount <> 0
         ORDER BY u.id, s.symbol
         LIMIT 300`,
      ),
      dbPool.query(
        `SELECT o.id, u.username, m.symbol, o.side, o.type, o.price, o.qty, o.filled_qty AS "filledQty", o.status
         FROM orders o
         JOIN users u ON u.id = o.user_id
         JOIN markets m ON m.id = o.market_id
         WHERE o.status IN ('PENDING', 'PARTIALLY_FILLED')
         ORDER BY o.id DESC
         LIMIT 100`,
      ),
      dbPool.query(
        `SELECT id, symbol, status FROM markets ORDER BY symbol`,
      ),
    ]);
    res.status(200).json({
      success: true,
      users: users.rows,
      balances: balances.rows,
      openOrders: orders.rows,
      markets: markets.rows,
    });
  } catch (error) {
    console.error('Failed to load operator overview:', error);
    res.status(500).json({ error: 'Unable to load the operator overview' });
  }
});

router.post('/markets/:id/status', async (req: Request, res: Response): Promise<void> => {
  if (!(await requireOperator(req, res))) return;
  const marketId = z.coerce.number().int().positive().safeParse(req.params.id);
  const parsed = z.object({ status: z.enum(['ACTIVE', 'INACTIVE']) }).safeParse(req.body);
  if (!marketId.success || !parsed.success) {
    res.status(400).json({ error: 'Choose ACTIVE or INACTIVE for a market' });
    return;
  }
  try {
    const result = await dbPool.query(
      `UPDATE markets SET status = $2 WHERE id = $1 RETURNING id, symbol, status`,
      [marketId.data, parsed.data.status],
    );
    if (!result.rows[0]) {
      res.status(404).json({ error: 'Market not found' });
      return;
    }
    res.status(200).json({ success: true, market: result.rows[0] });
  } catch (error) {
    console.error('Failed to update market status:', error);
    res.status(500).json({ error: 'Unable to update the market' });
  }
});

router.post('/users/:id/password', async (req: Request, res: Response): Promise<void> => {
  if (!(await requireOperator(req, res))) return;
  const userId = z.coerce.number().int().positive().safeParse(req.params.id);
  const parsed = z.object({ password: z.string().min(8).max(128) }).safeParse(req.body);
  if (!userId.success || !parsed.success) {
    res.status(400).json({ error: 'Enter a new password of at least 8 characters' });
    return;
  }
  try {
    const passwordHash = await bcrypt.hash(parsed.data.password, 12);
    const result = await dbPool.query(
      'UPDATE users SET password_hash = $2 WHERE id = $1 RETURNING id',
      [userId.data, passwordHash],
    );
    if (!result.rows[0]) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Operator password reset failed:', error);
    res.status(500).json({ error: 'Unable to reset the password' });
  }
});

export default router;
