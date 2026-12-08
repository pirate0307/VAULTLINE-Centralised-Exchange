import { Router, type Request, type Response } from 'express';
import Big from 'big.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { confirmAccountPassword } from '../auth/confirm-password.js';
import { dbPool } from '../config/db.js';
import { getAuthenticatedUserId, requireAuth } from '../middleware/auth.js';

const router = Router();
router.use(requireAuth);

const openSchema = z.object({
  marketId: z.coerce.number().int().positive(),
  side: z.enum(['LONG', 'SHORT']),
  leverage: z.coerce.number().int().min(1).max(20),
  quantity: z.string().trim().refine(
    (value) => /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && new Big(value).gt(0),
    'Enter a positive quantity',
  ),
});

type PositionRow = {
  id: string;
  market_id: number;
  side: 'LONG' | 'SHORT';
  leverage: number;
  quantity: string;
  entry_price: string;
  margin: string;
  status: string;
};

async function markPrice(client: PoolClient, marketId: number): Promise<string | null> {
  const result = await client.query(
    `SELECT price
     FROM trades
     WHERE market_id = $1
     ORDER BY executed_at DESC, id DESC
     LIMIT 1`,
    [marketId],
  );
  const price = result.rows[0]?.price;
  return typeof price === 'string' ? price : null;
}

function pnl(position: PositionRow, price: string): Big {
  const move = new Big(price).minus(position.entry_price).times(position.quantity);
  return position.side === 'LONG' ? move : move.times(-1);
}

async function settle(
  client: PoolClient,
  userId: string,
  position: PositionRow,
  price: string,
  liquidated: boolean,
): Promise<void> {
  const result = liquidated ? new Big(position.margin).times(-1) : pnl(position, price);
  const bounded = result.lt(new Big(position.margin).times(-1))
    ? new Big(position.margin).times(-1)
    : result;
  const quote = await client.query(
    `SELECT quote_asset_id FROM markets WHERE id = $1`,
    [position.market_id],
  );
  const quoteAssetId = quote.rows[0]?.quote_asset_id;
  await client.query(
    `UPDATE balances
     SET locked_amount = locked_amount - $3,
         total_amount = total_amount + $4
     WHERE user_id = $1 AND asset_id = $2`,
    [userId, quoteAssetId, position.margin, bounded.toFixed(8)],
  );
  await client.query(
    `UPDATE futures_positions
     SET status = $2,
         closed_at = NOW(),
         close_price = $3,
         realized_pnl = $4
     WHERE id = $1`,
    [
      position.id,
      liquidated ? 'LIQUIDATED' : 'CLOSED',
      price,
      bounded.toFixed(8),
    ],
  );
}

async function settleExpired(client: PoolClient, userId: string): Promise<void> {
  const open = await client.query(
    `SELECT id, market_id, side, leverage, quantity, entry_price, margin, status
     FROM futures_positions
     WHERE user_id = $1 AND status = 'OPEN'
     FOR UPDATE`,
    [userId],
  );
  for (const position of open.rows as PositionRow[]) {
    const price = await markPrice(client, position.market_id);
    if (!price) continue;
    if (pnl(position, price).lte(new Big(position.margin).times(-1))) {
      await settle(client, userId, position, price, true);
    }
  }
}

router.get('/positions', async (_req: Request, res: Response): Promise<void> => {
  const client = await dbPool.connect();
  try {
    const userId = getAuthenticatedUserId(res);
    await client.query('BEGIN');
    await settleExpired(client, userId);
    const result = await client.query(
      `SELECT p.id, p.market_id AS "marketId", m.symbol, p.side, p.leverage,
              p.quantity, p.entry_price AS "entryPrice", p.margin, p.status,
              p.opened_at AS "openedAt", p.closed_at AS "closedAt",
              p.close_price AS "closePrice", p.realized_pnl AS "realizedPnl"
       FROM futures_positions p
       JOIN markets m ON m.id = p.market_id
       WHERE p.user_id = $1
       ORDER BY p.id DESC
       LIMIT 50`,
      [userId],
    );
    await client.query('COMMIT');
    res.status(200).json({ success: true, positions: result.rows });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to load futures positions:', error);
    res.status(500).json({ error: 'Unable to load futures positions' });
  } finally {
    client.release();
  }
});

router.post('/positions', async (req: Request, res: Response): Promise<void> => {
  const parsed = openSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid futures order' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (!(await confirmAccountPassword(res, userId, req.body?.password))) return;
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const market = await client.query(
      `SELECT id, quote_asset_id
       FROM markets
       WHERE id = $1 AND status = 'ACTIVE'`,
      [parsed.data.marketId],
    );
    if (!market.rows[0]) {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Market not found' });
      return;
    }
    const price = await markPrice(client, parsed.data.marketId);
    if (!price) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'This market has no VAULTLINE trade yet, so there is no mark price' });
      return;
    }
    const margin = new Big(parsed.data.quantity).times(price).div(parsed.data.leverage);
    const locked = await client.query(
      `UPDATE balances
       SET locked_amount = locked_amount + $3
       WHERE user_id = $1 AND asset_id = $2
         AND total_amount - locked_amount >= $3
       RETURNING user_id`,
      [userId, market.rows[0].quote_asset_id, margin.toFixed(8)],
    );
    if (!locked.rows[0]) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'Not enough quote balance for this margin' });
      return;
    }
    const created = await client.query(
      `INSERT INTO futures_positions
         (user_id, market_id, side, leverage, quantity, entry_price, margin)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        userId,
        parsed.data.marketId,
        parsed.data.side,
        parsed.data.leverage,
        parsed.data.quantity,
        price,
        margin.toFixed(8),
      ],
    );
    await client.query('COMMIT');
    res.status(201).json({
      success: true,
      positionId: created.rows[0].id,
      entryPrice: price,
      margin: margin.toFixed(8),
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to open futures position:', error);
    res.status(500).json({ error: 'Unable to open the futures position' });
  } finally {
    client.release();
  }
});

router.post('/positions/:id/close', async (req: Request, res: Response): Promise<void> => {
  const positionId = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!positionId.success) {
    res.status(400).json({ error: 'Position id is required' });
    return;
  }
  const userId = getAuthenticatedUserId(res);
  if (!(await confirmAccountPassword(res, userId, req.body?.password))) return;
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `SELECT id, market_id, side, leverage, quantity, entry_price, margin, status
       FROM futures_positions
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [positionId.data, userId],
    );
    const position = result.rows[0] as PositionRow | undefined;
    if (!position || position.status !== 'OPEN') {
      await client.query('ROLLBACK');
      res.status(404).json({ error: 'Open position not found' });
      return;
    }
    const price = await markPrice(client, position.market_id);
    if (!price) {
      await client.query('ROLLBACK');
      res.status(400).json({ error: 'This market has no VAULTLINE trade yet' });
      return;
    }
    const liquidated = pnl(position, price).lte(new Big(position.margin).times(-1));
    await settle(client, userId, position, price, liquidated);
    await client.query('COMMIT');
    res.status(200).json({ success: true, status: liquidated ? 'LIQUIDATED' : 'CLOSED', price });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to close futures position:', error);
    res.status(500).json({ error: 'Unable to close the futures position' });
  } finally {
    client.release();
  }
});

export default router;
