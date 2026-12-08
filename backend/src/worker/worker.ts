import { hostname } from 'node:os';
import Big from 'big.js';
import type { PoolClient } from 'pg';
import { redisClient } from '../config/redis.js';
import { engine } from '../engine/orderbook.js';
import { dbPool } from '../config/db.js';
import { startHealthServer, stopHealthServer } from '../health.js';

const ORDER_STREAM = 'orders:queue';
const TRADE_STREAM = 'trades:queue';
const ENGINE_GROUP = 'cex-engine-v1';
const CONSUMER_NAME = `${hostname()}-${process.pid}`;
const ENGINE_ADVISORY_LOCK = '781234567890123';
const BATCH_SIZE = 20;
const CLAIM_IDLE_MS = 5_000;

type StreamMessage = [string, string[]];

type OrderPayload = {
  id: string;
  userId: string;
  marketId: string;
  side: 'BUY' | 'SELL';
  type: 'LIMIT' | 'MARKET';
};

type CancelPayload = {
  orderId: string;
  userId: string;
  marketId: string;
  side?: 'BUY' | 'SELL';
};

type PaperDropPayload = {
  orderId: string;
  marketId: string;
  side?: 'BUY' | 'SELL';
};

class PermanentOrderMessageError extends Error {}

let shuttingDown = false;
const processedEventIds = new Set<string>();
const pendingEnginePlans = new Map<
  string,
  {
    marketId: string;
    marketSymbol: string;
    stockId: string;
    matches: ReturnType<typeof engine.matchOrders>;
    cancellations: Array<{
      orderId: string;
      userId: string;
      marketId: string;
      side: 'BUY' | 'SELL';
    }>;
    marketOrderResult?: {
      orderId: string;
      userId: string;
      marketId: string;
    };
  }
>();
let leaseClient: PoolClient | null = null;
let workerTask: Promise<void> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asStreamMessages(value: unknown): StreamMessage[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  const stream = value[0] as [string, StreamMessage[]] | undefined;
  return Array.isArray(stream?.[1]) ? stream[1] : [];
}

function getField(fields: string[], key: string): string | undefined {
  const index = fields.indexOf(key);
  const value = index >= 0 ? fields[index + 1] : undefined;
  return typeof value === 'string' ? value : undefined;
}

async function releaseEngineLease(): Promise<void> {
  const client = leaseClient;
  leaseClient = null;
  if (!client) return;

  try {
    await client.query(
      'SELECT pg_advisory_unlock($1::bigint)',
      [ENGINE_ADVISORY_LOCK],
    );
  } catch (error) {
    console.error('[ENGINE] Advisory unlock failed:', error);
  }
  client.release();
}

async function acquireEngineLease(): Promise<void> {
  while (!shuttingDown) {
    const client = await dbPool.connect();
    try {
      const result = await client.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS locked',
        [ENGINE_ADVISORY_LOCK],
      );

      if (result.rows[0]?.locked === true) {
        leaseClient = client;
        console.log('[ENGINE] Acquired matching-engine advisory lock.');
        return;
      }
    } catch (error) {
      client.release();
      throw error;
    }

    client.release();
    console.warn(
      '[ENGINE] Advisory lock is held by another instance; waiting for it to exit.',
    );
    await sleep(2000);
  }
}

async function syncEngineCache(): Promise<void> {
  const result = await dbPool.query(`
    SELECT b.user_id, s.symbol, b.total_amount, b.locked_amount
    FROM balances b
    JOIN stocks s ON s.id = b.asset_id
  `);

  for (const row of result.rows) {
    const userId = String(row.user_id);
    const symbol = String(row.symbol);
    engine.initializeUserSpace(userId, symbol);
    engine.balances[userId]![symbol] = {
      available: new Big(String(row.total_amount))
        .minus(String(row.locked_amount))
        .toString(),
      locked: new Big(String(row.locked_amount)).toString(),
    };
  }

  console.log(`[ENGINE] Loaded ${result.rowCount ?? result.rows.length} balance rows.`);
}

async function storeAndPublishOrderBook(
  marketId: string,
  symbol: string,
): Promise<void> {
  const snapshot = {
    ...engine.getDepthSnapshot(marketId),
    symbol,
  };

  await redisClient.set(`orderbook:${marketId}`, JSON.stringify(snapshot));
  await redisClient.publish(
    'orderbook-updates',
    JSON.stringify({
      type: 'ORDERBOOK_SNAPSHOT',
      data: snapshot,
    }),
  );
}

async function hydrateOrderbooks(): Promise<void> {
  const result = await dbPool.query(`
    SELECT o.id, o.user_id, o.market_id, o.price, o.qty,
           o.filled_qty, o.side, o.type, o.created_at
    FROM orders o
    JOIN markets m ON m.id = o.market_id
    WHERE m.status = 'ACTIVE'
      AND o.status IN ('PENDING', 'PARTIALLY_FILLED')
      AND o.type = 'LIMIT'
    ORDER BY o.created_at ASC, o.id ASC
  `);

  for (const row of result.rows) {
    engine.restoreRestingOrder(row);
  }

  const markets = await dbPool.query(
    `SELECT id, symbol FROM markets WHERE status = 'ACTIVE'`,
  );

  for (const market of markets.rows) {
    await storeAndPublishOrderBook(String(market.id), String(market.symbol));
  }

  console.log(`[ENGINE] Restored ${result.rows.length} open limit orders.`);
}

async function ensureConsumerGroup(): Promise<void> {
  try {
    await redisClient.call(
      'XGROUP',
      'CREATE',
      ORDER_STREAM,
      ENGINE_GROUP,
      '0-0',
      'MKSTREAM',
    );
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) {
      throw error;
    }
  }
}

async function publishOutboxLoop(): Promise<void> {
  console.log('[OUTBOX] Publisher started.');

  while (!shuttingDown) {
    const client = await dbPool.connect();
    let transactionOpen = false;
    let lockedEventKeys: string[] = [];

    try {
      await client.query('BEGIN');
      transactionOpen = true;

      const pending = await client.query(
        `SELECT id, event_key, destination, target, event_type, payload
         FROM outbox_events
         WHERE processed_at IS NULL
           AND (
             published_at IS NULL
             OR published_at < CURRENT_TIMESTAMP - INTERVAL '30 seconds'
           )
         ORDER BY id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [BATCH_SIZE],
      );

      lockedEventKeys = pending.rows.map((event: { event_key: string }) =>
        String(event.event_key),
      );

      for (const event of pending.rows) {
        const payload =
          typeof event.payload === 'string'
            ? JSON.parse(event.payload)
            : event.payload;

        if (event.destination === 'STREAM') {
          await redisClient.xadd(
            String(event.target),
            '*',
            'eventId',
            String(event.event_key),
            String(event.event_type),
            JSON.stringify(payload),
          );
        } else if (event.destination === 'CHANNEL') {
          await redisClient.publish(
            String(event.target),
            JSON.stringify(payload),
          );
        } else {
          throw new Error(`Unsupported outbox destination: ${event.destination}`);
        }

        await client.query(
          `UPDATE outbox_events
           SET published_at = CURRENT_TIMESTAMP,
               processed_at = CASE
                 WHEN destination = 'CHANNEL' THEN CURRENT_TIMESTAMP
                 ELSE processed_at
               END,
               attempts = attempts + 1,
               last_error = NULL
           WHERE event_key = $1`,
          [event.event_key],
        );
      }

      await client.query('COMMIT');
      transactionOpen = false;

      if (pending.rows.length === 0) await sleep(500);
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackError) {
          console.error('[OUTBOX] Rollback failed:', rollbackError);
        }
      }

      const message =
        error instanceof Error ? error.message.slice(0, 2000) : String(error);
      if (lockedEventKeys.length > 0) {
        try {
          await client.query(
            `UPDATE outbox_events
             SET attempts = attempts + 1, last_error = $2
             WHERE event_key = ANY($1::text[]) AND published_at IS NULL`,
            [lockedEventKeys, message],
          );
        } catch (trackingError) {
          console.error('[OUTBOX] Could not record dispatch failure:', trackingError);
        }
      }
      console.error('[OUTBOX] Dispatch failed; pending events will be retried:', message);
      await sleep(1000);
    } finally {
      client.release();
    }
  }
}

async function persistEnginePlan(
  sourceEventId: string,
  plan: {
    stockId: string;
    matches: ReturnType<typeof engine.matchOrders>;
    cancellations: Array<{
      orderId: string;
      userId: string;
      marketId: string;
      side: 'BUY' | 'SELL';
    }>;
    marketOrderResult?: {
      orderId: string;
      userId: string;
      marketId: string;
    };
  },
): Promise<void> {
  const client = await dbPool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    for (const match of plan.matches) {
      const payload = {
        ...match,
        stockId: plan.stockId,
        eventKey: `trade:${match.buyerOrderId}:${match.sellerOrderId}`,
      };

      await client.query(
        `INSERT INTO outbox_events
           (event_key, destination, target, event_type, payload)
         VALUES ($1, 'STREAM', $2, 'tradeData', $3::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          `trade:${match.buyerOrderId}:${match.sellerOrderId}`,
          TRADE_STREAM,
          JSON.stringify(payload),
        ],
      );
    }

    for (const cancellation of plan.cancellations) {
      await client.query(
        `INSERT INTO outbox_events
           (event_key, destination, target, event_type, payload)
         VALUES ($1, 'STREAM', $2, 'cancelData', $3::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          `self-trade-cancel:${cancellation.orderId}`,
          TRADE_STREAM,
          JSON.stringify(cancellation),
        ],
      );
    }

    if (plan.marketOrderResult) {
      await client.query(
        `INSERT INTO outbox_events
           (event_key, destination, target, event_type, payload)
         VALUES ($1, 'STREAM', $2, 'marketOrderResult', $3::jsonb)
         ON CONFLICT (event_key) DO NOTHING`,
        [
          `market-finalize:${plan.marketOrderResult.orderId}`,
          TRADE_STREAM,
          JSON.stringify(plan.marketOrderResult),
        ],
      );
    }

    await client.query(
      `UPDATE outbox_events
       SET processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP)
       WHERE event_key = $1`,
      [sourceEventId],
    );

    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('[ENGINE] Execution-plan rollback failed:', rollbackError);
      }
    }
    throw error;
  } finally {
    client.release();
  }
}

async function markOrderEventProcessed(eventId: string): Promise<void> {
  await dbPool.query(
    `UPDATE outbox_events
     SET processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP)
     WHERE event_key = $1`,
    [eventId],
  );
}

async function processOrderEvent(
  eventId: string,
  payload: OrderPayload,
): Promise<void> {
  let plan = pendingEnginePlans.get(eventId);

  if (!plan) {
    if (
      !payload.id ||
      !payload.userId ||
      !payload.marketId ||
      !['BUY', 'SELL'].includes(payload.side) ||
      !['LIMIT', 'MARKET'].includes(payload.type)
    ) {
      throw new PermanentOrderMessageError('Invalid order event payload');
    }

    const orderResult = await dbPool.query(
      `SELECT o.id, o.user_id, o.market_id, o.side, o.type, o.price,
              o.qty, o.quote_amount, o.filled_qty, o.status, o.created_at,
              o.stock_id, m.symbol, m.qty_precision
       FROM orders o
       JOIN markets m ON m.id = o.market_id
       WHERE o.id = $1 AND o.user_id = $2 AND o.market_id = $3`,
      [payload.id, payload.userId, payload.marketId],
    );
    const order = orderResult.rows[0];

    if (
      !order ||
      !['PENDING', 'PARTIALLY_FILLED'].includes(String(order.status))
    ) {
      console.log(`[ENGINE] Ignoring order ${payload.id}; it is no longer open.`);
      await markOrderEventProcessed(eventId);
      return;
    }

    const marketId = String(order.market_id);
    const marketSymbol = String(order.symbol);
    const stockId = String(order.stock_id);
    let matches: ReturnType<typeof engine.matchOrders> = [];
    let cancellations: Array<{
      orderId: string;
      userId: string;
      marketId: string;
      side: 'BUY' | 'SELL';
    }> = [];
    let marketOrderResult:
      | { orderId: string; userId: string; marketId: string }
      | undefined;

    if (order.type === 'LIMIT') {
      let added: boolean;
      try {
        added = engine.addOrder({
          id: String(order.id),
          userId: String(order.user_id),
          marketId,
          price: String(order.price),
          qty: String(order.qty),
          filled: String(order.filled_qty),
          side: order.side,
          type: 'LIMIT',
          createdAt: (
            order.created_at instanceof Date
              ? order.created_at
              : new Date(String(order.created_at))
          ).toISOString(),
        });
      } catch (error) {
        throw new PermanentOrderMessageError(
          `Order ${order.id} cannot enter the order book: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      matches = engine.matchOrders(
        marketId,
        added ? String(order.id) : undefined,
      );
      cancellations = engine.drainSelfTradeCancellations();
    } else {
      let remainingQty = new Big(String(order.qty));
      let remainingQuote: Big | undefined;

      if (order.side === 'BUY') {
        const spentResult = await dbPool.query(
          `SELECT COALESCE(SUM(ROUND(price * quantity, 8)), 0::numeric) AS spent
           FROM trades
           WHERE buyer_order_id = $1 AND market_id = $2`,
          [order.id, marketId],
        );
        remainingQuote = new Big(String(order.quote_amount)).minus(
          String(spentResult.rows[0]?.spent ?? '0'),
        );
        if (remainingQuote.lt('0')) {
          throw new PermanentOrderMessageError(
            `Market buy order ${order.id} has exceeded its quote budget`,
          );
        }
      } else {
        remainingQty = remainingQty.minus(String(order.filled_qty));
        if (remainingQty.lt('0')) {
          throw new PermanentOrderMessageError(
            `Market sell order ${order.id} has been overfilled`,
          );
        }
      }

      try {
        matches =
          order.side === 'BUY'
            ? remainingQuote && remainingQuote.gt('0')
              ? engine.executeMarketOrder({
                  id: String(order.id),
                  userId: String(order.user_id),
                  marketId,
                  side: 'BUY',
                  qty: '0',
                  quoteAmount: remainingQuote.toString(),
                  qtyPrecision: Number(order.qty_precision),
                })
              : []
            : remainingQty.gt('0')
              ? engine.executeMarketOrder({
                  id: String(order.id),
                  userId: String(order.user_id),
                  marketId,
                  side: 'SELL',
                  qty: remainingQty.toString(),
                  qtyPrecision: Number(order.qty_precision),
                })
              : [];
      } catch (error) {
        throw new PermanentOrderMessageError(
          `Market order ${order.id} cannot execute: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      marketOrderResult = {
        orderId: String(order.id),
        userId: String(order.user_id),
        marketId,
      };
    }

    plan = {
      marketId,
      marketSymbol,
      stockId,
      matches,
      cancellations,
      ...(marketOrderResult ? { marketOrderResult } : {}),
    };
    pendingEnginePlans.set(eventId, plan);
  }

  await persistEnginePlan(eventId, plan);
  processedEventIds.add(eventId);
  pendingEnginePlans.delete(eventId);

  if (processedEventIds.size > 100000) {
    const oldest = processedEventIds.values().next().value;
    if (oldest) processedEventIds.delete(oldest);
  }

  await storeAndPublishOrderBook(plan.marketId, plan.marketSymbol);
}

async function processPaperDrop(
  eventId: string,
  payload: PaperDropPayload,
): Promise<void> {
  if (!payload.orderId || !payload.marketId) {
    throw new PermanentOrderMessageError('Invalid paper drop payload');
  }

  const side =
    payload.side === 'BUY' || payload.side === 'SELL' ? payload.side : undefined;
  engine.cancelOrder(String(payload.orderId), side, String(payload.marketId));
  await markOrderEventProcessed(eventId);

  const marketResult = await dbPool.query(
    `SELECT symbol FROM markets WHERE id = $1`,
    [payload.marketId],
  );
  const symbol = marketResult.rows[0]?.symbol;
  if (symbol) {
    await storeAndPublishOrderBook(String(payload.marketId), String(symbol));
  }
}

async function processCancelEvent(
  eventId: string,
  payload: CancelPayload,
): Promise<void> {
  if (!payload.orderId || !payload.userId || !payload.marketId) {
    throw new PermanentOrderMessageError('Invalid cancellation event payload');
  }

  engine.cancelOrder(
    String(payload.orderId),
    payload.side === 'BUY' || payload.side === 'SELL'
      ? payload.side
      : undefined,
    String(payload.marketId),
  );

  const client = await dbPool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;
    await client.query(
      `INSERT INTO outbox_events
         (event_key, destination, target, event_type, payload)
       VALUES ($1, 'STREAM', $2, 'cancelData', $3::jsonb)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        `engine-cancel:${payload.orderId}`,
        TRADE_STREAM,
        JSON.stringify(payload),
      ],
    );
    await client.query(
      `UPDATE outbox_events
       SET processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP)
       WHERE event_key = $1`,
      [eventId],
    );
    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('[ENGINE] Cancellation outbox rollback failed:', rollbackError);
      }
    }
    throw error;
  } finally {
    client.release();
  }

  const marketResult = await dbPool.query(
    `SELECT symbol FROM markets WHERE id = $1`,
    [payload.marketId],
  );
  const symbol = marketResult.rows[0]?.symbol;
  processedEventIds.add(eventId);

  if (processedEventIds.size > 100000) {
    const oldest = processedEventIds.values().next().value;
    if (oldest) processedEventIds.delete(oldest);
  }

  if (symbol) {
    await storeAndPublishOrderBook(String(payload.marketId), String(symbol));
  }
}

async function processOrderMessage(message: StreamMessage): Promise<void> {
  const [messageId, fields] = message;
  const eventId = getField(fields, 'eventId') ?? messageId;

  if (processedEventIds.has(eventId)) {
    await redisClient.call('XACK', ORDER_STREAM, ENGINE_GROUP, messageId);
    return;
  }

  const rawOrder = getField(fields, 'orderData');
  const rawCancel = getField(fields, 'cancelData');
  const rawDrop = getField(fields, 'paperDrop');

  if (rawOrder) {
    let payload: OrderPayload;
    try {
      payload = JSON.parse(rawOrder) as OrderPayload;
    } catch {
      throw new PermanentOrderMessageError('Order event payload is not valid JSON');
    }
    await processOrderEvent(eventId, payload);
  } else if (rawCancel) {
    let payload: CancelPayload;
    try {
      payload = JSON.parse(rawCancel) as CancelPayload;
    } catch {
      throw new PermanentOrderMessageError('Cancellation event payload is not valid JSON');
    }
    await processCancelEvent(eventId, payload);
  } else if (rawDrop) {
    let payload: PaperDropPayload;
    try {
      payload = JSON.parse(rawDrop) as PaperDropPayload;
    } catch {
      throw new PermanentOrderMessageError('Paper drop payload is not valid JSON');
    }
    await processPaperDrop(eventId, payload);
  } else {
    throw new PermanentOrderMessageError(
      `Order stream message ${messageId} has no recognized payload`,
    );
  }

  processedEventIds.add(eventId);
  if (processedEventIds.size > 100000) {
    const oldest = processedEventIds.values().next().value;
    if (oldest) processedEventIds.delete(oldest);
  }

  await redisClient.call(
    'XACK',
    ORDER_STREAM,
    ENGINE_GROUP,
    messageId,
  );
}

async function readClaimedOrderMessages(): Promise<StreamMessage[]> {
  const result = (await redisClient.call(
    'XAUTOCLAIM',
    ORDER_STREAM,
    ENGINE_GROUP,
    CONSUMER_NAME,
    String(CLAIM_IDLE_MS),
    '0-0',
    'COUNT',
    String(BATCH_SIZE),
  )) as [string, StreamMessage[], string[]];

  return Array.isArray(result?.[1]) ? result[1] : [];
}

async function readNewOrderMessages(): Promise<StreamMessage[]> {
  const result = await redisClient.call(
    'XREADGROUP',
    'GROUP',
    ENGINE_GROUP,
    CONSUMER_NAME,
    'COUNT',
    String(BATCH_SIZE),
    'BLOCK',
    '5000',
    'STREAMS',
    ORDER_STREAM,
    '>',
  );

  return asStreamMessages(result);
}

async function processOrderStream(): Promise<void> {
  console.log(`[ENGINE] Consuming ${ORDER_STREAM} as ${CONSUMER_NAME}.`);

  while (!shuttingDown) {
    try {
      const pending = await readClaimedOrderMessages();
      const messages = pending.length > 0 ? pending : await readNewOrderMessages();

      for (const message of messages) {
        if (shuttingDown) break;
        try {
          await processOrderMessage(message);
        } catch (error) {
          if (error instanceof PermanentOrderMessageError) {
            const [messageId, fields] = message;
            await redisClient.xadd(
              'orders:dead-letter',
              '*',
              'sourceStream',
              ORDER_STREAM,
              'sourceId',
              messageId,
              'fields',
              JSON.stringify(fields),
              'error',
              error.message.slice(0, 2000),
            );
            const eventId = getField(fields, 'eventId');
            if (eventId) await markOrderEventProcessed(eventId);
            await redisClient.call('XACK', ORDER_STREAM, ENGINE_GROUP, messageId);
            console.error('[ENGINE] Invalid order event moved to dead-letter stream:', error.message);
          } else {
            throw error;
          }
        }
      }
    } catch (error) {
      if (shuttingDown) break;
      console.error('[ENGINE] Order event failed; it remains pending for retry:', error);
      await sleep(1000);
    }
  }
}

async function shutdownWorker(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[ENGINE] Received ${signal}; shutting down gracefully.`);

  try {
    if (workerTask) {
      await workerTask;
    }

    await releaseEngineLease();

    try {
      await redisClient.quit();
    } catch {
      redisClient.disconnect();
    }

    await stopHealthServer();
    await dbPool.end();
    process.exit(0);
  } catch (error) {
    console.error('[ENGINE] Shutdown failed:', error);
    process.exit(1);
  }
}

async function startWorker(): Promise<void> {
  while (!shuttingDown && !leaseClient) {
    try {
      await acquireEngineLease();
      if (shuttingDown || !leaseClient) return;
      await syncEngineCache();
      await hydrateOrderbooks();
      await ensureConsumerGroup();
      break;
    } catch (error) {
      if (shuttingDown) return;
      console.error('[ENGINE] Startup failed; retrying in 2s:', error);
      await releaseEngineLease();
      await sleep(2000);
    }
  }

  if (shuttingDown || !leaseClient) return;
  console.log('[ENGINE] Startup recovery completed.');
  await Promise.all([publishOutboxLoop(), processOrderStream()]);
}

if (process.env.NODE_ENV !== 'test') {
  startHealthServer();
  process.on('SIGTERM', () => void shutdownWorker('SIGTERM'));
  process.on('SIGINT', () => void shutdownWorker('SIGINT'));

  const task = startWorker();
  workerTask = task;
  void task.catch((error: unknown) => {
    console.error('[ENGINE] Fatal startup error:', error);
    process.exit(1);
  });
}
