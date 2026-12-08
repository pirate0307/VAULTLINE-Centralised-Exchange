import { Router, type Request, type Response } from 'express';
import Big from 'big.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { dbPool } from '../config/db.js';
import {
  getAuthenticatedUserId,
  requireAuth,
} from '../middleware/auth.js';

const router = Router();
router.use(requireAuth);

class OrderRequestError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
  ) {
    super(message);
  }
}

const positiveDecimal = z
  .string()
  .max(64)
  .refine(
    (value) =>
      /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) &&
      new Big(value).gt('0'),
    'Enter a positive plain decimal value',
  );

const limitOrderSchema = z.object({
  marketId: z.coerce.number().int().positive(),
  price: positiveDecimal,
  qty: positiveDecimal,
  side: z.enum(['BUY', 'SELL']),
  type: z.literal('LIMIT'),
});

const marketOrderSchema = z.discriminatedUnion('side', [
  z.object({
    marketId: z.coerce.number().int().positive(),
    side: z.literal('BUY'),
    type: z.literal('MARKET'),
    quoteAmount: positiveDecimal,
  }),
  z.object({
    marketId: z.coerce.number().int().positive(),
    side: z.literal('SELL'),
    type: z.literal('MARKET'),
    qty: positiveDecimal,
  }),
]);

const orderSchema = z.union([limitOrderSchema, marketOrderSchema]);

function decimalPlaces(value: string): number {
  return value.split('.')[1]?.length ?? 0;
}

function integerDigits(value: string): number {
  return value.split('.')[0]?.replace(/^0+/, '').length ?? 0;
}

function isNumeric28_8(value: string): boolean {
  return integerDigits(value) <= 20 && decimalPlaces(value) <= 8;
}

async function rollbackQuietly(
  client: PoolClient,
  transactionOpen: boolean,
): Promise<void> {
  if (!transactionOpen) return;
  try {
    await client.query('ROLLBACK');
  } catch (rollbackError) {
    console.error('[ORDERS] Transaction rollback failed:', rollbackError);
  }
}

router.post('/', async (req: Request, res: Response): Promise<void> => {
  const parsed = orderSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: 'Invalid order',
      issues: parsed.error.issues.map(({ path, message }) => ({
        path: path.join('.'),
        message,
      })),
    });
    return;
  }

  const userId = getAuthenticatedUserId(res);
  const verified = await dbPool.query(
    'SELECT email_verified FROM users WHERE id = $1',
    [userId],
  );
  if (!verified.rows[0]?.email_verified) {
    res.status(403).json({ error: 'Verify your email before placing orders' });
    return;
  }
  const { marketId, side, type } = parsed.data;
  let price = '0';
  let qty = '0';
  let quoteAmount: string | null = null;

  if (parsed.data.type === 'LIMIT') {
    price = parsed.data.price;
    qty = parsed.data.qty;
  } else if (parsed.data.side === 'BUY') {
    quoteAmount = parsed.data.quoteAmount;
  } else {
    qty = parsed.data.qty;
  }

  if (
    !isNumeric28_8(price) ||
    !isNumeric28_8(qty) ||
    (quoteAmount !== null && !isNumeric28_8(quoteAmount))
  ) {
    res.status(400).json({
      error: 'Price, quantity, or quote amount exceeds NUMERIC(28,8) limits',
    });
    return;
  }

  const client = await dbPool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const marketResult = await client.query(
      `SELECT id, symbol, base_asset_id, quote_asset_id,
              price_precision, qty_precision
       FROM markets
       WHERE id = $1 AND status = 'ACTIVE'
       FOR SHARE`,
      [marketId],
    );
    const market = marketResult.rows[0];

    if (!market) {
      throw new OrderRequestError('Active market not found', 404);
    }

    if (
      (type === 'LIMIT' &&
        (decimalPlaces(price) > Number(market.price_precision) ||
          decimalPlaces(qty) > Number(market.qty_precision))) ||
      (type === 'MARKET' &&
        side === 'SELL' &&
        decimalPlaces(qty) > Number(market.qty_precision))
    ) {
      throw new OrderRequestError(
        'Price or quantity exceeds the market precision',
        400,
      );
    }

    const baseAssetId = Number(market.base_asset_id);
    const quoteAssetId = Number(market.quote_asset_id);
    const assetIdToLock = side === 'BUY' ? quoteAssetId : baseAssetId;
    const amountToLock =
      side === 'BUY'
        ? type === 'MARKET'
          ? new Big(String(quoteAmount))
          : new Big(price).times(qty)
        : new Big(qty);

    const normalizedReservation = amountToLock.toFixed();
    if (
      !amountToLock.gt('0') ||
      integerDigits(normalizedReservation) > 20 ||
      decimalPlaces(normalizedReservation) > 8
    ) {
      throw new OrderRequestError('Order reservation exceeds supported balance precision', 400);
    }

    const balanceResult = await client.query(
      `SELECT total_amount, locked_amount
       FROM balances
       WHERE user_id = $1 AND asset_id = $2
       FOR UPDATE`,
      [userId, assetIdToLock],
    );
    const balance = balanceResult.rows[0];

    if (!balance) {
      throw new OrderRequestError('Balance record not found for this asset', 400);
    }

    const available = new Big(String(balance.total_amount)).minus(
      String(balance.locked_amount),
    );
    if (available.lt(amountToLock)) {
      throw new OrderRequestError('Insufficient available balance', 400);
    }

    const reservationResult = await client.query(
      `UPDATE balances
       SET locked_amount = locked_amount + $1::numeric
       WHERE user_id = $2 AND asset_id = $3
         AND total_amount - locked_amount >= $1::numeric`,
      [amountToLock.toString(), userId, assetIdToLock],
    );
    if (reservationResult.rowCount !== 1) {
      throw new OrderRequestError('Insufficient available balance', 400);
    }

    const orderResult = await client.query(
      `INSERT INTO orders
         (user_id, stock_id, market_id, side, type, price, qty,
          quote_amount, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING')
       RETURNING id`,
      [
        userId,
        baseAssetId,
        marketId,
        side,
        type,
        price,
        qty,
        quoteAmount,
      ],
    );

    const orderId = String(orderResult.rows[0].id);
    const orderPayload = {
      id: orderId,
      userId: String(userId),
      stockId: String(baseAssetId),
      marketId: String(marketId),
      marketSymbol: String(market.symbol),
      price,
      qty,
      quoteAmount,
      qtyPrecision: Number(market.qty_precision),
      filled: '0',
      side,
      type,
    };

    await client.query(
      `INSERT INTO outbox_events
         (event_key, destination, target, event_type, payload)
       VALUES ($1, 'STREAM', 'orders:queue', 'orderData', $2::jsonb)`,
      [`order:${orderId}`, JSON.stringify(orderPayload)],
    );

    await client.query('COMMIT');
    transactionOpen = false;

    res.status(201).json({
      success: true,
      message: `${type === 'MARKET' ? 'Market' : 'Limit'} order accepted and queued`,
      orderId,
      marketId,
      symbol: market.symbol,
    });
  } catch (error) {
    await rollbackQuietly(client, transactionOpen);

    if (error instanceof OrderRequestError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }

    console.error('[ORDERS] Order placement failed:', error);
    res.status(500).json({ error: 'Unable to place order' });
  } finally {
    client.release();
  }
});

router.get('/open', async (_req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthenticatedUserId(res);
    const result = await dbPool.query(
      `SELECT o.*, m.symbol AS market_symbol
       FROM orders o
       JOIN markets m ON m.id = o.market_id
       WHERE o.user_id = $1
         AND o.type = 'LIMIT'
         AND o.status IN ('PENDING', 'PARTIALLY_FILLED')
       ORDER BY o.created_at DESC`,
      [userId],
    );
    res.status(200).json({ success: true, orders: result.rows });
  } catch (error) {
    console.error('[ORDERS] Error fetching open orders:', error);
    res.status(500).json({ error: 'Unable to fetch open orders' });
  }
});

router.get('/history', async (_req: Request, res: Response): Promise<void> => {
  try {
    const userId = getAuthenticatedUserId(res);
    const result = await dbPool.query(
      `SELECT o.id, o.market_id, m.symbol AS market_symbol,
              o.side, o.type, o.price, o.qty,
              CASE
                WHEN o.type = 'MARKET' AND o.side = 'BUY'
                  THEN o.filled_qty
                ELSE LEAST(o.qty, GREATEST(o.filled_qty, execution.filled_qty))
              END AS filled_qty,
              CASE
                WHEN o.status IN ('PENDING', 'PARTIALLY_FILLED')
                  AND execution.filled_qty > 0
                THEN CASE
                  WHEN o.type = 'MARKET' AND o.side = 'BUY' THEN 'PARTIALLY_FILLED'
                  WHEN execution.filled_qty >= o.qty THEN 'FILLED'
                  ELSE 'PARTIALLY_FILLED'
                END
                ELSE o.status
              END AS status,
              o.created_at
       FROM orders o
       JOIN markets m ON m.id = o.market_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(t.quantity), 0::numeric) AS filled_qty
         FROM trades t
         WHERE t.buyer_order_id = o.id OR t.seller_order_id = o.id
       ) execution ON TRUE
       WHERE o.user_id = $1
         AND (
           o.status IN ('FILLED', 'CANCELLED', 'PARTIALLY_FILLED')
           OR execution.filled_qty > 0
         )
       ORDER BY o.created_at DESC
       LIMIT 100`,
      [userId],
    );
    res.status(200).json({ success: true, orders: result.rows });
  } catch (error) {
    console.error('[ORDERS] Error fetching order history:', error);
    res.status(500).json({ error: 'Unable to fetch order history' });
  }
});

router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  const userId = getAuthenticatedUserId(res);
  const orderId = req.params.id;

  if (typeof orderId !== 'string' || !/^\d+$/.test(orderId)) {
    res.status(400).json({ error: 'Invalid order ID' });
    return;
  }

  const client = await dbPool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const orderResult = await client.query(
      `SELECT id, market_id, side, type, status
       FROM orders
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [orderId, userId],
    );
    const order = orderResult.rows[0];

    if (!order) {
      throw new OrderRequestError('Order not found', 404);
    }
    if (order.type === 'MARKET') {
      throw new OrderRequestError(
        'Market orders cannot be cancelled after submission',
        409,
      );
    }
    if (!['PENDING', 'PARTIALLY_FILLED'].includes(order.status)) {
      throw new OrderRequestError('Order is no longer open', 409);
    }

    const cancelPayload = {
      orderId: String(order.id),
      userId: String(userId),
      marketId: String(order.market_id),
      side: order.side,
    };

    await client.query(
      `INSERT INTO outbox_events
         (event_key, destination, target, event_type, payload)
       VALUES ($1, 'STREAM', 'orders:queue', 'cancelData', $2::jsonb)
       ON CONFLICT (event_key) DO NOTHING`,
      [`cancel:${orderId}`, JSON.stringify(cancelPayload)],
    );

    await client.query('COMMIT');
    transactionOpen = false;

    res.status(202).json({
      success: true,
      message: 'Cancellation queued',
    });
  } catch (error) {
    await rollbackQuietly(client, transactionOpen);

    if (error instanceof OrderRequestError) {
      res.status(error.statusCode).json({ error: error.message });
      return;
    }

    console.error('[ORDERS] Failed to queue order cancellation:', error);
    res.status(500).json({ error: 'Unable to queue cancellation' });
  } finally {
    client.release();
  }
});

export default router;
