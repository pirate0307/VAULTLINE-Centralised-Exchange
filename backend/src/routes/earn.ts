import { Router, type Request, type Response } from 'express';
import Big from 'big.js';
import { z } from 'zod';
import { confirmAccountPassword } from '../auth/confirm-password.js';
import { dbPool } from '../config/db.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';

const router = Router();

router.get('/products', async (_req: Request, res: Response): Promise<void> => {
  try {
    const result = await dbPool.query(
      `SELECT p.id, s.symbol, p.name, p.apy, p.lock_days AS "lockDays",
              p.min_amount AS "minAmount"
       FROM earn_products p
       JOIN stocks s ON s.id = p.asset_id
       ORDER BY s.symbol, p.lock_days`,
    );
    res.status(200).json({ success: true, products: result.rows });
  } catch (error) {
    console.error('Failed to load Earn products:', error);
    res.status(500).json({ error: 'Unable to load Earn products' });
  }
});

router.get('/subscriptions', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  const client = await dbPool.connect();
  try {
    const userId = getAuthenticatedUserId(res);
    await client.query('BEGIN');
    await client.query(
      `UPDATE earn_subscriptions
       SET accrued = accrued + principal * (
             SELECT apy FROM earn_products WHERE id = earn_subscriptions.product_id
           ) * EXTRACT(EPOCH FROM (NOW() - last_accrual_at)) / (365 * 24 * 60 * 60),
           last_accrual_at = NOW()
       WHERE user_id = $1 AND status = 'ACTIVE'`,
      [userId],
    );
    const result = await client.query(
      `SELECT sub.id, s.symbol, p.name, p.apy, p.lock_days AS "lockDays",
              sub.principal, sub.accrued, sub.status,
              sub.started_at AS "startedAt"
       FROM earn_subscriptions sub
       JOIN earn_products p ON p.id = sub.product_id
       JOIN stocks s ON s.id = p.asset_id
       WHERE sub.user_id = $1
       ORDER BY sub.id DESC`,
      [userId],
    );
    await client.query('COMMIT');
    res.status(200).json({ success: true, subscriptions: result.rows });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to load Earn subscriptions:', error);
    res.status(500).json({ error: 'Unable to load Earn subscriptions' });
  } finally {
    client.release();
  }
});

router.post('/subscriptions', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const parsed = z.object({
    productId: z.coerce.number().int().positive(),
    amount: z.string().trim().refine((value) => new Big(value).gt(0), 'Enter a positive amount'),
  }).safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid subscription' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (!(await confirmAccountPassword(res, userId, req.body?.password))) return;
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const product = await client.query(
      'SELECT id, asset_id, min_amount FROM earn_products WHERE id = $1',
      [parsed.data.productId],
    );
    const row = product.rows[0] as { id: number; asset_id: number; min_amount: string } | undefined;
    if (!row) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Earn product not found' });
      return;
    }
    if (new Big(parsed.data.amount).lt(row.min_amount)) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: `Minimum subscription is ${row.min_amount}` });
      return;
    }
    const locked = await client.query(
      `UPDATE balances
       SET locked_amount = locked_amount + $3
       WHERE user_id = $1 AND asset_id = $2
         AND total_amount - locked_amount >= $3
       RETURNING user_id`,
      [userId, row.asset_id, parsed.data.amount],
    );
    if (!locked.rows[0]) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Not enough available balance to subscribe' });
      return;
    }
    const created = await client.query(
      `INSERT INTO earn_subscriptions (user_id, product_id, principal)
       VALUES ($1, $2, $3)
       RETURNING id`,
      [userId, row.id, parsed.data.amount],
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, subscriptionId: created.rows[0].id });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to subscribe to Earn:', error);
    res.status(500).json({ error: 'Unable to subscribe' });
  } finally {
    client.release();
  }
});

router.post('/subscriptions/:id/redeem', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const subscriptionId = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!subscriptionId.success) {
    res.status(400).json({ error: 'Subscription id is required' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (!(await confirmAccountPassword(res, userId, req.body?.password))) return;
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT sub.id, sub.principal, sub.accrued, sub.status, sub.started_at,
              sub.last_accrual_at, p.asset_id, p.lock_days, p.apy
       FROM earn_subscriptions sub
       JOIN earn_products p ON p.id = sub.product_id
       WHERE sub.id = $1 AND sub.user_id = $2
       FOR UPDATE OF sub`,
      [subscriptionId.data, userId],
    );
    const subscription = result.rows[0] as {
      principal: string;
      accrued: string;
      status: string;
      started_at: Date;
      last_accrual_at: Date;
      asset_id: number;
      lock_days: number;
      apy: string;
    } | undefined;
    if (!subscription || subscription.status !== 'ACTIVE') {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Active subscription not found' });
      return;
    }
    const unlockAt = new Date(subscription.started_at).getTime() + subscription.lock_days * 86400000;
    if (subscription.lock_days > 0 && Date.now() < unlockAt) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'This product is still in its lock period' });
      return;
    }
    const elapsedSeconds = Math.max(0, (Date.now() - new Date(subscription.last_accrual_at).getTime()) / 1000);
    const accrued = new Big(subscription.accrued).plus(
      new Big(subscription.principal).times(subscription.apy).times(elapsedSeconds).div(365 * 24 * 60 * 60),
    );
    await client.query(
      `UPDATE balances
       SET locked_amount = locked_amount - $3,
           total_amount = total_amount + $4
       WHERE user_id = $1 AND asset_id = $2`,
      [userId, subscription.asset_id, subscription.principal, accrued.toFixed(8)],
    );
    await client.query(
      `UPDATE earn_subscriptions
       SET status = 'REDEEMED', accrued = $2, redeemed_at = NOW(), last_accrual_at = NOW()
       WHERE id = $1`,
      [subscriptionId.data, accrued.toFixed(8)],
    );
    await client.query('COMMIT');
    res.status(200).json({ success: true, payout: new Big(subscription.principal).plus(accrued).toFixed(8) });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to redeem Earn subscription:', error);
    res.status(500).json({ error: 'Unable to redeem the subscription' });
  } finally {
    client.release();
  }
});

export default router;
