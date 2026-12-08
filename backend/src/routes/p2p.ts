import { Router, type Request, type Response } from 'express';
import Big from 'big.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { confirmAccountPassword } from '../auth/confirm-password.js';
import { dbPool } from '../config/db.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';

const router = Router();

const offerSchema = z.object({
  symbol: z.string().trim().min(1).max(10).transform((symbol) => symbol.toUpperCase()),
  side: z.enum(['BUY', 'SELL']),
  price: z.string().trim().refine((value) => new Big(value).gt(0), 'Enter a positive price'),
  amount: z.string().trim().refine((value) => new Big(value).gt(0), 'Enter a positive amount'),
  paymentMethod: z.string().trim().min(2).max(80),
});

const takeSchema = z.object({
  amount: z.string().trim().refine((value) => new Big(value).gt(0), 'Enter a positive amount'),
});

async function assetId(client: PoolClient, symbol: string): Promise<number | null> {
  const result = await client.query('SELECT id FROM stocks WHERE symbol = $1', [symbol]);
  return result.rows[0]?.id ?? null;
}

async function usdtId(client: PoolClient): Promise<number | null> {
  return assetId(client, 'USDT');
}

async function lockAmount(
  client: PoolClient,
  userId: string,
  asset: number,
  amount: string,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE balances
     SET locked_amount = locked_amount + $3
     WHERE user_id = $1 AND asset_id = $2
       AND total_amount - locked_amount >= $3
     RETURNING user_id`,
    [userId, asset, amount],
  );
  return Boolean(result.rows[0]);
}

async function unlockAmount(
  client: PoolClient,
  userId: string,
  asset: number,
  amount: string,
): Promise<void> {
  await client.query(
    `UPDATE balances
     SET locked_amount = locked_amount - $3
     WHERE user_id = $1 AND asset_id = $2`,
    [userId, asset, amount],
  );
}

router.get('/offers', async (_req: Request, res: Response): Promise<void> => {
  try {
    const result = await dbPool.query(
      `SELECT o.id, o.user_id AS "userId", u.username, s.symbol, o.side, o.price,
              o.remaining, o.payment_method AS "paymentMethod", o.created_at AS "createdAt"
       FROM p2p_offers o
       JOIN users u ON u.id = o.user_id
       JOIN stocks s ON s.id = o.asset_id
       WHERE o.status = 'OPEN' AND o.remaining > 0
       ORDER BY o.id DESC
       LIMIT 100`,
    );
    res.status(200).json({ success: true, offers: result.rows });
  } catch (error) {
    console.error('Failed to load P2P offers:', error);
    res.status(500).json({ error: 'Unable to load P2P offers' });
  }
});

router.get('/trades', requireAuth, async (_req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthenticatedUserId(res);
    const result = await dbPool.query(
      `SELECT t.id, t.offer_id AS "offerId", s.symbol, t.amount, t.price, t.status,
              t.buyer_id AS "buyerId", t.seller_id AS "sellerId",
              t.created_at AS "createdAt"
       FROM p2p_trades t
       JOIN stocks s ON s.id = t.asset_id
       WHERE t.buyer_id = $1 OR t.seller_id = $1
       ORDER BY t.id DESC
       LIMIT 50`,
      [userId],
    );
    res.status(200).json({ success: true, trades: result.rows });
  } catch (error) {
    console.error('Failed to load P2P trades:', error);
    res.status(500).json({ error: 'Unable to load P2P trades' });
  }
});

router.post('/offers', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const parsed = offerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid offer' });
    return;
  }
  if (parsed.data.symbol === 'USDT') {
    res.status(400).json({ error: 'Choose the crypto asset being advertised. Price is quoted in USDT.' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (!(await confirmAccountPassword(res, userId, req.body?.password))) return;
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const cryptoId = await assetId(client, parsed.data.symbol);
    const quoteId = await usdtId(client);
    if (!cryptoId || !quoteId) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Asset not found' });
      return;
    }
    const quoteAmount = new Big(parsed.data.amount).times(parsed.data.price).toFixed(8);
    const locked = parsed.data.side === 'SELL'
      ? await lockAmount(client, userId, cryptoId, parsed.data.amount)
      : await lockAmount(client, userId, quoteId, quoteAmount);
    if (!locked) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Not enough available balance to escrow this offer' });
      return;
    }
    const created = await client.query(
      `INSERT INTO p2p_offers
         (user_id, asset_id, side, price, total_amount, remaining, payment_method)
       VALUES ($1, $2, $3, $4, $5, $5, $6)
       RETURNING id`,
      [userId, cryptoId, parsed.data.side, parsed.data.price, parsed.data.amount, parsed.data.paymentMethod],
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, offerId: created.rows[0].id });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to create P2P offer:', error);
    res.status(500).json({ error: 'Unable to create the offer' });
  } finally {
    client.release();
  }
});

router.post('/offers/:id/cancel', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const offerId = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!offerId.success) {
    res.status(400).json({ error: 'Offer id is required' });
    return;
  }
  const client = await dbPool.connect();
  try {
    const userId = getAuthenticatedUserId(res);
    await client.query('BEGIN');
    const offerResult = await client.query(
      `SELECT id, user_id, asset_id, side, price, remaining, status
       FROM p2p_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId.data],
    );
    const offer = offerResult.rows[0] as {
      user_id: number;
      asset_id: number;
      side: 'BUY' | 'SELL';
      price: string;
      remaining: string;
      status: string;
    } | undefined;
    if (!offer || offer.status !== 'OPEN' || String(offer.user_id) !== userId) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Open offer not found' });
      return;
    }
    if (new Big(offer.remaining).gt(0)) {
      const quoteId = await usdtId(client);
      if (!quoteId) throw new Error('USDT missing');
      if (offer.side === 'SELL') {
        await unlockAmount(client, userId, offer.asset_id, offer.remaining);
      } else {
        await unlockAmount(client, userId, quoteId, new Big(offer.remaining).times(offer.price).toFixed(8));
      }
    }
    await client.query(
      `UPDATE p2p_offers SET status = 'CANCELLED', remaining = 0 WHERE id = $1`,
      [offerId.data],
    );
    await client.query('COMMIT');
    res.status(200).json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to cancel P2P offer:', error);
    res.status(500).json({ error: 'Unable to cancel the offer' });
  } finally {
    client.release();
  }
});

router.post('/offers/:id/take', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const offerId = z.coerce.number().int().positive().safeParse(req.params.id);
  const parsed = takeSchema.safeParse(req.body);
  if (!offerId.success || !parsed.success) {
    res.status(400).json({ error: 'Enter a valid offer and amount' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (!(await confirmAccountPassword(res, userId, req.body?.password))) return;
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const offerResult = await client.query(
      `SELECT id, user_id, asset_id, side, price, remaining, status
       FROM p2p_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId.data],
    );
    const offer = offerResult.rows[0] as {
      id: string;
      user_id: number;
      asset_id: number;
      side: 'BUY' | 'SELL';
      price: string;
      remaining: string;
      status: string;
    } | undefined;
    if (!offer || offer.status !== 'OPEN' || new Big(offer.remaining).lt(parsed.data.amount)) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Offer does not have enough remaining amount' });
      return;
    }
    if (String(offer.user_id) === userId) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'You cannot take your own offer' });
      return;
    }
    const quoteId = await usdtId(client);
    if (!quoteId) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: 'USDT is not configured' });
      return;
    }
    if (offer.side === 'BUY') {
      const locked = await lockAmount(client, userId, offer.asset_id, parsed.data.amount);
      if (!locked) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: 'Not enough crypto to sell into this offer' });
        return;
      }
    }
    await client.query(
      `UPDATE p2p_offers
       SET remaining = remaining - $2,
           status = CASE WHEN remaining - $2 = 0 THEN 'CLOSED' ELSE status END
       WHERE id = $1`,
      [offer.id, parsed.data.amount],
    );
    const buyerId = offer.side === 'SELL' ? userId : offer.user_id;
    const sellerId = offer.side === 'SELL' ? offer.user_id : userId;
    const created = await client.query(
      `INSERT INTO p2p_trades (offer_id, buyer_id, seller_id, asset_id, amount, price)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [offer.id, buyerId, sellerId, offer.asset_id, parsed.data.amount, offer.price],
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, tradeId: created.rows[0].id });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to take P2P offer:', error);
    res.status(500).json({ error: 'Unable to take the offer' });
  } finally {
    client.release();
  }
});

router.post('/trades/:id/paid', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const tradeId = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!tradeId.success) {
    res.status(400).json({ error: 'Trade id is required' });
    return;
  }
  try {
    const userId = getAuthenticatedUserId(res);
    const result = await dbPool.query(
      `UPDATE p2p_trades
       SET status = 'PAID'
       WHERE id = $1 AND buyer_id = $2 AND status = 'ESCROW'
       RETURNING id`,
      [tradeId.data, userId],
    );
    if (!result.rows[0]) {
      res.status(400).json({ error: 'Only the buyer can mark an escrowed trade as paid' });
      return;
    }
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Failed to mark P2P trade paid:', error);
    res.status(500).json({ error: 'Unable to update the trade' });
  }
});

router.post('/trades/:id/release', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const tradeId = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!tradeId.success) {
    res.status(400).json({ error: 'Trade id is required' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (!(await confirmAccountPassword(res, userId, req.body?.password))) return;
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const tradeResult = await client.query(
      `SELECT t.id, t.buyer_id, t.seller_id, t.asset_id, t.amount, t.price, t.status, o.side
       FROM p2p_trades t
       JOIN p2p_offers o ON o.id = t.offer_id
       WHERE t.id = $1
       FOR UPDATE OF t`,
      [tradeId.data],
    );
    const trade = tradeResult.rows[0] as {
      buyer_id: number;
      seller_id: number;
      asset_id: number;
      amount: string;
      price: string;
      status: string;
      side: 'BUY' | 'SELL';
    } | undefined;
    if (!trade || !['ESCROW', 'PAID', 'DISPUTED'].includes(trade.status)) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Trade cannot be released' });
      return;
    }
    const admin = await client.query('SELECT is_admin FROM users WHERE id = $1', [userId]);
    if (String(trade.seller_id) !== userId && !admin.rows[0]?.is_admin) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Only the seller or an operator can release escrow' });
      return;
    }
    const quoteId = await usdtId(client);
    if (!quoteId) throw new Error('USDT missing');
    const quoteAmount = new Big(trade.amount).times(trade.price).toFixed(8);
    await client.query(
      `UPDATE balances
       SET locked_amount = locked_amount - $3, total_amount = total_amount - $3
       WHERE user_id = $1 AND asset_id = $2`,
      [trade.seller_id, trade.asset_id, trade.amount],
    );
    await client.query(
      `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
       VALUES ($1, $2, $3, 0)
       ON CONFLICT (user_id, asset_id)
       DO UPDATE SET total_amount = balances.total_amount + EXCLUDED.total_amount`,
      [trade.buyer_id, trade.asset_id, trade.amount],
    );
    if (trade.side === 'BUY') {
      await client.query(
        `UPDATE balances
         SET locked_amount = locked_amount - $3, total_amount = total_amount - $3
         WHERE user_id = $1 AND asset_id = $2`,
        [trade.buyer_id, quoteId, quoteAmount],
      );
      await client.query(
        `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
         VALUES ($1, $2, $3, 0)
         ON CONFLICT (user_id, asset_id)
         DO UPDATE SET total_amount = balances.total_amount + EXCLUDED.total_amount`,
        [trade.seller_id, quoteId, quoteAmount],
      );
    }
    await client.query(`UPDATE p2p_trades SET status = 'RELEASED' WHERE id = $1`, [tradeId.data]);
    await client.query('COMMIT');
    res.status(200).json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to release P2P escrow:', error);
    res.status(500).json({ error: 'Unable to release escrow' });
  } finally {
    client.release();
  }
});

router.post('/trades/:id/cancel', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const tradeId = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!tradeId.success) {
    res.status(400).json({ error: 'Trade id is required' });
    return;
  }
  const client = await dbPool.connect();
  try {
    const userId = getAuthenticatedUserId(res);
    await client.query('BEGIN');
    const tradeResult = await client.query(
      `SELECT t.id, t.offer_id, t.buyer_id, t.seller_id, t.asset_id, t.amount, t.status, o.side, o.user_id
       FROM p2p_trades t
       JOIN p2p_offers o ON o.id = t.offer_id
       WHERE t.id = $1
       FOR UPDATE OF t`,
      [tradeId.data],
    );
    const trade = tradeResult.rows[0] as {
      offer_id: string;
      buyer_id: number;
      seller_id: number;
      asset_id: number;
      amount: string;
      status: string;
      side: 'BUY' | 'SELL';
      user_id: number;
    } | undefined;
    if (!trade || !['ESCROW', 'PAID', 'DISPUTED'].includes(trade.status)) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Trade cannot be cancelled' });
      return;
    }
    const admin = await client.query('SELECT is_admin FROM users WHERE id = $1', [userId]);
    const party = String(trade.buyer_id) === userId || String(trade.seller_id) === userId;
    if (!party && !admin.rows[0]?.is_admin) {
      await client.query('ROLLBACK');
      res.status(403).json({ error: 'Only the trade parties or an operator can cancel' });
      return;
    }
    if (trade.status === 'PAID' && !admin.rows[0]?.is_admin) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'A paid trade must be released or disputed' });
      return;
    }
    if (trade.side === 'BUY') {
      await unlockAmount(client, String(trade.seller_id), trade.asset_id, trade.amount);
    }
    await client.query(
      `UPDATE p2p_offers
       SET remaining = remaining + $2, status = 'OPEN'
       WHERE id = $1`,
      [trade.offer_id, trade.amount],
    );
    await client.query(`UPDATE p2p_trades SET status = 'CANCELLED' WHERE id = $1`, [tradeId.data]);
    await client.query('COMMIT');
    res.status(200).json({ success: true });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to cancel P2P trade:', error);
    res.status(500).json({ error: 'Unable to cancel the trade' });
  } finally {
    client.release();
  }
});

router.post('/trades/:id/dispute', requireAuth, async (req: Request, res: Response): Promise<void> => {
  const tradeId = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!tradeId.success) {
    res.status(400).json({ error: 'Trade id is required' });
    return;
  }
  try {
    const userId = getAuthenticatedUserId(res);
    const result = await dbPool.query(
      `UPDATE p2p_trades
       SET status = 'DISPUTED'
       WHERE id = $1
         AND status IN ('ESCROW', 'PAID')
         AND (buyer_id = $2 OR seller_id = $2)
       RETURNING id`,
      [tradeId.data, userId],
    );
    if (!result.rows[0]) {
      res.status(400).json({ error: 'Trade cannot be disputed' });
      return;
    }
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('Failed to dispute P2P trade:', error);
    res.status(500).json({ error: 'Unable to open a dispute' });
  }
});

export default router;
