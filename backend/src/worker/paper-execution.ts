import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import Big from 'big.js';
import type { PoolClient } from 'pg';
import { dbPool } from '../config/db.js';
import { redisClient } from '../config/redis.js';
import { startHealthServer, stopHealthServer } from '../health.js';
import { paperExecutionPrice, paperFillQuantity } from './paper-price.js';

const SYSTEM_USERNAME = 'vaultline-book';
const PAPER_ADVISORY_LOCK = '781234567890125';
const PRICE_HOSTS = [
  'https://data-api.binance.vision',
  'https://api.binance.com',
];
const CYCLE_MS = 3_000;
const QUOTE_BUFFER = '1';

let shuttingDown = false;
let leaseClient: PoolClient | null = null;
let workerTask: Promise<void> | null = null;
let systemUserId: string | null = null;

type RestingOrder = {
  id: string;
  user_id: string;
  market_id: string;
  side: 'BUY' | 'SELL';
  price: string;
  qty: string;
  filled_qty: string;
  symbol: string;
  price_precision: number;
  qty_precision: number;
  base_asset_id: string;
  quote_asset_id: string;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    return JSON.parse(value) as Record<string, unknown>;
  }
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  return {};
}

async function binancePrice(symbol: string): Promise<string | null> {
  const pair = symbol.replace('/', '').toUpperCase();
  for (const host of PRICE_HOSTS) {
    try {
      const response = await fetch(
        `${host}/api/v3/ticker/price?symbol=${encodeURIComponent(pair)}`,
        { signal: AbortSignal.timeout(5_000) },
      );
      if (!response.ok) continue;
      const body = (await response.json()) as { price?: string };
      if (body.price && new Big(body.price).gt('0')) return body.price;
    } catch {
      continue;
    }
  }
  return null;
}

async function ensureSystemUser(client: PoolClient): Promise<string> {
  if (systemUserId) return systemUserId;
  const existing = await client.query(
    `SELECT id FROM users WHERE username = $1`,
    [SYSTEM_USERNAME],
  );
  if (existing.rows[0]) {
    systemUserId = String(existing.rows[0].id);
    return systemUserId;
  }

  const passwordHash = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
  const inserted = await client.query(
    `INSERT INTO users (username, password_hash, email_verified)
     VALUES ($1, $2, TRUE)
     ON CONFLICT (username) DO NOTHING
     RETURNING id`,
    [SYSTEM_USERNAME, passwordHash],
  );
  if (inserted.rows[0]) {
    systemUserId = String(inserted.rows[0].id);
    return systemUserId;
  }

  const again = await client.query(
    `SELECT id FROM users WHERE username = $1`,
    [SYSTEM_USERNAME],
  );
  systemUserId = String(again.rows[0].id);
  return systemUserId;
}

async function unwindAbandonedCounterparty(
  client: PoolClient,
  payload: Record<string, unknown>,
): Promise<void> {
  const systemOrderId = Number(payload.systemOrderId);
  if (!Number.isSafeInteger(systemOrderId) || systemOrderId <= 0) return;

  const trade = await client.query(
    `SELECT id FROM trades
     WHERE buyer_order_id = $1 OR seller_order_id = $1
     LIMIT 1`,
    [systemOrderId],
  );
  if (trade.rows.length > 0) return;

  const orderResult = await client.query(
    `SELECT o.id, o.user_id, o.side, o.price, o.qty, o.status,
            m.base_asset_id, m.quote_asset_id
     FROM orders o
     JOIN markets m ON m.id = o.market_id
     WHERE o.id = $1
     FOR UPDATE`,
    [systemOrderId],
  );
  const order = orderResult.rows[0];
  if (!order || !['PENDING', 'PARTIALLY_FILLED'].includes(String(order.status))) {
    return;
  }

  const qty = new Big(String(order.qty));
  if (String(order.side) === 'SELL') {
    const balance = await client.query(
      `UPDATE balances
       SET total_amount = total_amount - $1::numeric,
           locked_amount = locked_amount - $1::numeric
       WHERE user_id = $2 AND asset_id = $3
         AND total_amount >= $1::numeric
         AND locked_amount >= $1::numeric`,
      [qty.toString(), order.user_id, order.base_asset_id],
    );
    if (balance.rowCount !== 1) {
      throw new Error(`Paper inventory for order ${systemOrderId} could not be released`);
    }
  } else {
    const reserved = new Big(String(order.price)).times(qty).round(8, Big.roundHalfUp);
    const credited = reserved.plus(QUOTE_BUFFER);
    const balance = await client.query(
      `UPDATE balances
       SET total_amount = total_amount - $1::numeric,
           locked_amount = locked_amount - $2::numeric
       WHERE user_id = $3 AND asset_id = $4
         AND total_amount >= $1::numeric
         AND locked_amount >= $2::numeric`,
      [credited.toString(), reserved.toString(), order.user_id, order.quote_asset_id],
    );
    if (balance.rowCount !== 1) {
      throw new Error(`Paper quote for order ${systemOrderId} could not be released`);
    }
  }

  await client.query(
    `UPDATE orders
     SET status = 'CANCELLED'
     WHERE id = $1 AND status IN ('PENDING', 'PARTIALLY_FILLED')`,
    [systemOrderId],
  );
}

async function enqueuePaperFill(
  order: RestingOrder,
  executionPrice: string,
  quantity: string,
): Promise<void> {
  const client = await dbPool.connect();
  let transactionOpen = false;
  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const locked = await client.query(
      `SELECT id, user_id, side, status
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [order.id],
    );
    const current = locked.rows[0];
    if (
      !current ||
      !['PENDING', 'PARTIALLY_FILLED'].includes(String(current.status)) ||
      String(current.user_id) !== order.user_id
    ) {
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    const previous = await client.query(
      `SELECT processed_at, payload
       FROM outbox_events
       WHERE event_key LIKE $1
       ORDER BY id DESC
       LIMIT 1`,
      [`paper-trade:${order.id}:%`],
    );
    if (previous.rows[0] && previous.rows[0].processed_at == null) {
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    if (previous.rows[0]) {
      await client.query('SAVEPOINT paper_unwind');
      try {
        await unwindAbandonedCounterparty(client, asRecord(previous.rows[0].payload));
        await client.query('RELEASE SAVEPOINT paper_unwind');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT paper_unwind');
        console.error(
          `[PAPER] Could not clear an earlier counterparty for order ${order.id}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }

    const bookUserId = await ensureSystemUser(client);
    const systemSide = order.side === 'BUY' ? 'SELL' : 'BUY';
    const inserted = await client.query(
      `INSERT INTO orders
         (user_id, stock_id, market_id, side, type, price, qty, quote_amount, status)
       VALUES ($1, $2, $3, $4, 'LIMIT', $5::numeric, $6::numeric, NULL, 'PENDING')
       RETURNING id`,
      [
        bookUserId,
        order.base_asset_id,
        order.market_id,
        systemSide,
        executionPrice,
        quantity,
      ],
    );
    const systemOrderId = String(inserted.rows[0].id);

    if (systemSide === 'SELL') {
      await client.query(
        `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
         VALUES ($1, $2, $3::numeric, $3::numeric)
         ON CONFLICT (user_id, asset_id)
         DO UPDATE SET
           total_amount = balances.total_amount + EXCLUDED.total_amount,
           locked_amount = balances.locked_amount + EXCLUDED.locked_amount`,
        [bookUserId, order.base_asset_id, quantity],
      );
    } else {
      const reserved = new Big(executionPrice).times(quantity).round(8, Big.roundHalfUp);
      const credited = reserved.plus(QUOTE_BUFFER);
      await client.query(
        `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
         VALUES ($1, $2, $3::numeric, $4::numeric)
         ON CONFLICT (user_id, asset_id)
         DO UPDATE SET
           total_amount = balances.total_amount + EXCLUDED.total_amount,
           locked_amount = balances.locked_amount + EXCLUDED.locked_amount`,
        [bookUserId, order.quote_asset_id, credited.toString(), reserved.toString()],
      );
    }

    const userIsBuyer = order.side === 'BUY';
    const payload = {
      marketId: order.market_id,
      price: executionPrice,
      qty: quantity,
      buyerId: userIsBuyer ? order.user_id : bookUserId,
      sellerId: userIsBuyer ? bookUserId : order.user_id,
      buyerOrderId: userIsBuyer ? order.id : systemOrderId,
      sellerOrderId: userIsBuyer ? systemOrderId : order.id,
      stockId: order.base_asset_id,
      systemOrderId,
      userOrderId: order.id,
    };
    const tradeKey = `paper-trade:${order.id}:${systemOrderId}`;

    await client.query(
      `INSERT INTO outbox_events
         (event_key, destination, target, event_type, payload)
       VALUES ($1, 'STREAM', 'trades:queue', 'tradeData', $2::jsonb)`,
      [tradeKey, JSON.stringify(payload)],
    );
    await client.query(
      `INSERT INTO outbox_events
         (event_key, destination, target, event_type, payload)
       VALUES ($1, 'STREAM', 'orders:queue', 'paperDrop', $2::jsonb)`,
      [
        `paper-drop:${order.id}:${systemOrderId}`,
        JSON.stringify({
          orderId: order.id,
          marketId: order.market_id,
          side: order.side,
        }),
      ],
    );

    await client.query('COMMIT');
    transactionOpen = false;
    console.log(
      `[PAPER] Queued ${order.side} order ${order.id} on ${order.symbol} for ${quantity} at ${executionPrice}`,
    );
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('[PAPER] Rollback failed:', rollbackError);
      }
    }
    console.error(
      `[PAPER] Could not queue a fill for order ${order.id}:`,
      error instanceof Error ? error.message : error,
    );
  } finally {
    client.release();
  }
}

async function runOnce(): Promise<void> {
  const result = await dbPool.query(
    `SELECT o.id, o.user_id, o.market_id, o.side, o.price::text AS price,
            o.qty::text AS qty, o.filled_qty::text AS filled_qty,
            m.symbol, m.price_precision, m.qty_precision,
            m.base_asset_id, m.quote_asset_id
     FROM orders o
     JOIN markets m ON m.id = o.market_id
     JOIN users u ON u.id = o.user_id
     WHERE m.status = 'ACTIVE'
       AND o.type = 'LIMIT'
       AND o.status IN ('PENDING', 'PARTIALLY_FILLED')
       AND o.qty > o.filled_qty
       AND u.username <> $1
     ORDER BY o.created_at ASC, o.id ASC`,
    [SYSTEM_USERNAME],
  );

  const orders: RestingOrder[] = result.rows.map((row) => ({
    id: String(row.id),
    user_id: String(row.user_id),
    market_id: String(row.market_id),
    side: row.side === 'SELL' ? 'SELL' : 'BUY',
    price: String(row.price),
    qty: String(row.qty),
    filled_qty: String(row.filled_qty),
    symbol: String(row.symbol),
    price_precision: Number(row.price_precision),
    qty_precision: Number(row.qty_precision),
    base_asset_id: String(row.base_asset_id),
    quote_asset_id: String(row.quote_asset_id),
  }));

  const prices = new Map<string, string | null>();
  for (const symbol of new Set(orders.map((order) => order.symbol))) {
    prices.set(symbol, await binancePrice(symbol));
  }

  for (const order of orders) {
    if (shuttingDown) return;
    const marketPrice = prices.get(order.symbol);
    if (!marketPrice) continue;
    const executionPrice = paperExecutionPrice({
      side: order.side,
      limitPrice: order.price,
      marketPrice,
      pricePrecision: order.price_precision,
    });
    const quantity = paperFillQuantity(
      order.qty,
      order.filled_qty,
      order.qty_precision,
    );
    if (!executionPrice || !quantity) continue;
    await enqueuePaperFill(order, executionPrice, quantity);
  }
}

async function releaseLease(): Promise<void> {
  const client = leaseClient;
  leaseClient = null;
  if (!client) return;
  try {
    await client.query(
      'SELECT pg_advisory_unlock($1::bigint)',
      [PAPER_ADVISORY_LOCK],
    );
  } catch (error) {
    console.error('[PAPER] Advisory unlock failed:', error);
  }
  client.release();
}

async function acquireLease(): Promise<void> {
  while (!shuttingDown) {
    const client = await dbPool.connect();
    try {
      const result = await client.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS locked',
        [PAPER_ADVISORY_LOCK],
      );
      if (result.rows[0]?.locked === true) {
        leaseClient = client;
        console.log('[PAPER] Acquired paper-execution advisory lock.');
        return;
      }
    } catch (error) {
      client.release();
      throw error;
    }
    client.release();
    console.warn('[PAPER] Advisory lock is held by another instance; waiting.');
    await sleep(2_000);
  }
}

async function loop(): Promise<void> {
  await acquireLease();
  if (shuttingDown || !leaseClient) return;
  console.log('[PAPER] Filling resting paper orders from the Binance price.');

  while (!shuttingDown) {
    try {
      await runOnce();
    } catch (error) {
      console.error('[PAPER] Cycle failed:', error);
    }
    await sleep(CYCLE_MS);
  }
}

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[PAPER] Received ${signal}; shutting down gracefully.`);

  try {
    if (workerTask) await workerTask;
    await releaseLease();
    try {
      await redisClient.quit();
    } catch {
      redisClient.disconnect();
    }
    await stopHealthServer();
    await dbPool.end();
    process.exit(0);
  } catch (error) {
    console.error('[PAPER] Shutdown failed:', error);
    process.exit(1);
  }
}

if (process.env.NODE_ENV !== 'test') {
  startHealthServer();
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  const task = loop();
  workerTask = task;
  void task.catch((error: unknown) => {
    console.error('[PAPER] Fatal startup error:', error);
    process.exit(1);
  });
}
