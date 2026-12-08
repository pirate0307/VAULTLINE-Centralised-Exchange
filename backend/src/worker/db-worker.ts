import { hostname } from 'node:os';
import Big from 'big.js';
import type { PoolClient } from 'pg';
import { redisClient } from '../config/redis.js';
import { dbPool } from '../config/db.js';
import { startHealthServer, stopHealthServer } from '../health.js';

type TradePayload = {
  buyerId: string;
  sellerId: string;
  marketId: string;
  price: string;
  qty: string;
  buyerOrderId: string;
  sellerOrderId: string;
};

type CancelPayload = {
  orderId: string;
  userId: string;
  marketId: string;
};

type MarketOrderResultPayload = {
  orderId: string;
  userId: string;
  marketId: string;
};

type StreamMessage = [string, string[]];

class PermanentMessageError extends Error {}

const TRADE_STREAM = 'trades:queue';
const DEAD_LETTER_STREAM = 'trades:dead-letter';
const DB_GROUP = 'cex-db-settlement-v1';
const CONSUMER_NAME = `${hostname()}-${process.pid}`;
const BATCH_SIZE = 20;
const CLAIM_IDLE_MS = 5_000;
const DB_WORKER_ADVISORY_LOCK = '781234567890124';

let shuttingDown = false;
let leaseClient: PoolClient | null = null;
let workerTask: Promise<void> | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decimalPlaces(value: string): number {
  return new Big(value).toFixed().split('.')[1]?.length ?? 0;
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

function parsePayload<T>(raw: string | undefined, label: string): T {
  if (!raw) throw new PermanentMessageError(`${label} payload is missing`);
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new PermanentMessageError(`${label} payload is not valid JSON`);
  }
}


async function releaseDbWorkerLease(): Promise<void> {
  const client = leaseClient;
  leaseClient = null;
  if (!client) return;

  try {
    await client.query(
      'SELECT pg_advisory_unlock($1::bigint)',
      [DB_WORKER_ADVISORY_LOCK],
    );
  } catch (error) {
    console.error('[DB_WORKER] Advisory unlock failed:', error);
  }
  client.release();
}

async function acquireDbWorkerLease(): Promise<void> {
  while (!shuttingDown) {
    const client = await dbPool.connect();
    try {
      const result = await client.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS locked',
        [DB_WORKER_ADVISORY_LOCK],
      );

      if (result.rows[0]?.locked === true) {
        leaseClient = client;
        console.log('[DB_WORKER] Acquired settlement advisory lock.');
        return;
      }
    } catch (error) {
      client.release();
      throw error;
    }

    client.release();
    console.warn(
      '[DB_WORKER] Advisory lock is held by another instance; waiting for it to exit.',
    );
    await sleep(2000);
  }
}

async function ensureConsumerGroup(): Promise<void> {
  try {
    await redisClient.call(
      'XGROUP',
      'CREATE',
      TRADE_STREAM,
      DB_GROUP,
      '0-0',
      'MKSTREAM',
    );
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('BUSYGROUP')) {
      throw error;
    }
  }
}

async function addNotificationOutbox(
  client: PoolClient,
  eventKey: string,
  type: string,
  data: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events
       (event_key, destination, target, event_type, payload)
     VALUES ($1, 'CHANNEL', 'trade-updates', $2, $3::jsonb)
     ON CONFLICT (event_key) DO NOTHING`,
    [
      eventKey,
      type,
      JSON.stringify({
        type,
        data: {
          ...data,
          timeStamp: Date.now(),
        },
      }),
    ],
  );
}

async function markOutboxEventProcessed(
  client: PoolClient,
  eventKey?: string,
): Promise<void> {
  if (!eventKey) return;
  await client.query(
    `UPDATE outbox_events
     SET processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP)
     WHERE event_key = $1`,
    [eventKey],
  );
}

export async function persistTradeToDB(
  trade: TradePayload,
  eventKey?: string,
): Promise<void> {
  if (
    !trade.buyerOrderId ||
    !trade.sellerOrderId ||
    !trade.marketId ||
    !trade.buyerId ||
    !trade.sellerId ||
    trade.buyerId === trade.sellerId
  ) {
    throw new PermanentMessageError(
      'Trade payload has missing IDs or attempts self-trading',
    );
  }

  const price = new Big(String(trade.price));
  const quantity = new Big(String(trade.qty));

  if (!price.gt('0') || !quantity.gt('0')) {
    throw new PermanentMessageError('Trade price and quantity must be positive');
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
       WHERE id = $1`,
      [trade.marketId],
    );
    const market = marketResult.rows[0];
    if (!market) {
      throw new PermanentMessageError(`Market ${trade.marketId} not found`);
    }

    const orderIds = [Number(trade.buyerOrderId), Number(trade.sellerOrderId)];
    if (
      orderIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      orderIds[0] === orderIds[1]
    ) {
      throw new PermanentMessageError('Trade order IDs are invalid');
    }

    const ordersResult = await client.query(
      `SELECT id, user_id, stock_id, market_id, side, type, price, qty,
              quote_amount, filled_qty, status
       FROM orders
       WHERE id = ANY($1::int[])
       ORDER BY id
       FOR UPDATE`,
      [orderIds],
    );

    if (ordersResult.rows.length !== 2) {
      throw new PermanentMessageError('Both trade orders must exist');
    }

    const orders = new Map(
      ordersResult.rows.map((order: Record<string, unknown>) => [
        String(order.id),
        order,
      ]),
    );
    const buyerOrder = orders.get(String(trade.buyerOrderId));
    const sellerOrder = orders.get(String(trade.sellerOrderId));

    const participantResult = await client.query(
      `SELECT id
       FROM users
       WHERE username = 'vaultline-book'
         AND id IN ($1::int, $2::int)`,
      [trade.buyerId, trade.sellerId],
    );
    if (participantResult.rows.length > 0) {
      throw new PermanentMessageError(
        'A trade needs a buy and a sell from two customer accounts',
      );
    }

    if (
      !buyerOrder ||
      !sellerOrder ||
      String(buyerOrder.side) !== 'BUY' ||
      String(sellerOrder.side) !== 'SELL' ||
      String(buyerOrder.market_id) !== String(trade.marketId) ||
      String(sellerOrder.market_id) !== String(trade.marketId) ||
      String(buyerOrder.user_id) !== String(trade.buyerId) ||
      String(sellerOrder.user_id) !== String(trade.sellerId) ||
      String(buyerOrder.stock_id) !== String(market.base_asset_id) ||
      String(sellerOrder.stock_id) !== String(market.base_asset_id)
    ) {
      throw new PermanentMessageError(
        'Trade payload does not match the order owners, sides, or market',
      );
    }

    const duplicateResult = await client.query(
      `SELECT id FROM trades
       WHERE buyer_order_id = $1 AND seller_order_id = $2`,
      [trade.buyerOrderId, trade.sellerOrderId],
    );

    if (duplicateResult.rows.length > 0) {
      await markOutboxEventProcessed(client, eventKey);
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    if (
      !['PENDING', 'PARTIALLY_FILLED'].includes(String(buyerOrder.status)) ||
      !['PENDING', 'PARTIALLY_FILLED'].includes(String(sellerOrder.status))
    ) {
      throw new PermanentMessageError('Trade references an order that is not open');
    }

    if (
      decimalPlaces(price.toString()) > Math.min(8, Number(market.price_precision)) ||
      decimalPlaces(quantity.toString()) > Math.min(8, Number(market.qty_precision))
    ) {
      throw new PermanentMessageError('Trade exceeds the market precision');
    }

    const buyerFilled = new Big(String(buyerOrder.filled_qty));
    const sellerFilled = new Big(String(sellerOrder.filled_qty));
    const buyerRemaining = new Big(String(buyerOrder.qty)).minus(buyerFilled);
    const sellerRemaining = new Big(String(sellerOrder.qty)).minus(sellerFilled);

    if (String(buyerOrder.type) === 'LIMIT') {
      if (
        quantity.gt(buyerRemaining) ||
        price.gt(String(buyerOrder.price))
      ) {
        throw new PermanentMessageError('Trade exceeds the buyer limit order');
      }
    } else if (String(buyerOrder.type) !== 'MARKET') {
      throw new PermanentMessageError('Unsupported buyer order type');
    }

    if (String(sellerOrder.type) === 'LIMIT') {
      if (
        quantity.gt(sellerRemaining) ||
        price.lt(String(sellerOrder.price))
      ) {
        throw new PermanentMessageError('Trade exceeds the seller limit order');
      }
    } else if (
      String(sellerOrder.type) !== 'MARKET' ||
      quantity.gt(sellerRemaining)
    ) {
      throw new PermanentMessageError('Trade exceeds the seller market order');
    }

    const spentResult = await client.query(
      `SELECT COALESCE(SUM(price * quantity), 0::numeric) AS spent
       FROM trades
       WHERE buyer_order_id = $1 AND market_id = $2`,
      [trade.buyerOrderId, trade.marketId],
    );
    // Round cumulative notional so split fills cannot exceed the buyer's reservation.
    const spentBefore = new Big(String(spentResult.rows[0]?.spent ?? '0'));
    const spentAfter = spentBefore.plus(price.times(quantity));
    const roundedSpentBefore = spentBefore.round(8, Big.roundHalfUp);
    const roundedSpentAfter = spentAfter.round(8, Big.roundHalfUp);
    const totalTradeValue = roundedSpentAfter.minus(roundedSpentBefore);

    if (String(buyerOrder.type) === 'MARKET') {
      const budget = new Big(String(buyerOrder.quote_amount));
      if (roundedSpentAfter.gt(budget)) {
        throw new PermanentMessageError('Market buy trade exceeds its quote budget');
      }
    }

    const insertedTrade = await client.query(
      `INSERT INTO trades
         (market_id, buyer_id, seller_id, symbol, quantity,
          buyer_order_id, seller_order_id, price)
       VALUES ($1, $2, $3, $4, $5::numeric, $6, $7, $8::numeric)
       ON CONFLICT (buyer_order_id, seller_order_id) DO NOTHING
       RETURNING id`,
      [
        trade.marketId,
        trade.buyerId,
        trade.sellerId,
        market.symbol,
        quantity.toString(),
        trade.buyerOrderId,
        trade.sellerOrderId,
        price.toString(),
      ],
    );

    if (insertedTrade.rows.length === 0) {
      await markOutboxEventProcessed(client, eventKey);
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    await client.query(
      `INSERT INTO fills
         (stock_id, market_id, price, qty, buy_order_id, sell_order_id)
       VALUES ($1, $2, $3::numeric, $4::numeric, $5, $6)`,
      [
        market.base_asset_id,
        trade.marketId,
        price.toString(),
        quantity.toString(),
        trade.buyerOrderId,
        trade.sellerOrderId,
      ],
    );

    const updatedOrders = await client.query(
      `UPDATE orders
       SET filled_qty = filled_qty + $1::numeric,
           status = CASE
             WHEN type = 'MARKET' THEN 'PARTIALLY_FILLED'
             WHEN filled_qty + $1::numeric >= qty THEN 'FILLED'
             ELSE 'PARTIALLY_FILLED'
           END
       WHERE id = ANY($2::int[])
         AND status IN ('PENDING', 'PARTIALLY_FILLED')`,
      [quantity.toString(), orderIds],
    );

    if (updatedOrders.rowCount !== 2) {
      throw new Error('Both trade orders could not be updated');
    }

    const buyerReservedValue =
      String(buyerOrder.type) === 'MARKET'
        ? totalTradeValue
        : new Big(String(buyerOrder.price))
            .times(buyerFilled.plus(quantity))
            .round(8, Big.roundHalfUp)
            .minus(
              new Big(String(buyerOrder.price))
                .times(buyerFilled)
                .round(8, Big.roundHalfUp),
            );

    const buyerBalance = await client.query(
      `UPDATE balances
       SET total_amount = total_amount - $1::numeric,
           locked_amount = locked_amount - $2::numeric
       WHERE user_id = $3 AND asset_id = $4
         AND total_amount >= $1::numeric
         AND locked_amount >= $2::numeric`,
      [
        totalTradeValue.toString(),
        buyerReservedValue.toString(),
        trade.buyerId,
        market.quote_asset_id,
      ],
    );

    if (buyerBalance.rowCount !== 1) {
      throw new Error('Buyer quote balance could not be settled');
    }

    await client.query(
      `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
       VALUES ($1, $2, $3::numeric, 0)
       ON CONFLICT (user_id, asset_id)
       DO UPDATE SET total_amount = balances.total_amount + EXCLUDED.total_amount`,
      [trade.buyerId, market.base_asset_id, quantity.toString()],
    );

    const sellerBalance = await client.query(
      `UPDATE balances
       SET total_amount = total_amount - $1::numeric,
           locked_amount = locked_amount - $1::numeric
       WHERE user_id = $2 AND asset_id = $3
         AND total_amount >= $1::numeric
         AND locked_amount >= $1::numeric`,
      [quantity.toString(), trade.sellerId, market.base_asset_id],
    );

    if (sellerBalance.rowCount !== 1) {
      throw new Error('Seller base balance could not be settled');
    }

    await client.query(
      `INSERT INTO balances (user_id, asset_id, total_amount, locked_amount)
       VALUES ($1, $2, $3::numeric, 0)
       ON CONFLICT (user_id, asset_id)
       DO UPDATE SET total_amount = balances.total_amount + EXCLUDED.total_amount`,
      [trade.sellerId, market.quote_asset_id, totalTradeValue.toString()],
    );

    const tradeId = String(insertedTrade.rows[0].id);
    await addNotificationOutbox(client, `notification:trade:${tradeId}`, 'TRADE_EXECUTED', {
      marketId: String(trade.marketId),
      symbol: String(market.symbol),
      price: price.toString(),
      qty: quantity.toString(),
    });
    await markOutboxEventProcessed(client, eventKey);

    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('[DB_WORKER] Trade rollback failed:', rollbackError);
      }
    }
    console.error('[DB_WORKER] Failed to settle trade:', error);
    throw error;
  } finally {
    client.release();
  }
}

export async function finalizeMarketOrder(
  result: MarketOrderResultPayload,
  eventKey?: string,
): Promise<void> {
  const client = await dbPool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const orderResult = await client.query(
      `SELECT id, user_id, market_id, side, type, qty, quote_amount,
              filled_qty, status
       FROM orders
       WHERE id = $1 AND user_id = $2 AND market_id = $3
       FOR UPDATE`,
      [result.orderId, result.userId, result.marketId],
    );
    const order = orderResult.rows[0];

    if (
      !order ||
      order.type !== 'MARKET' ||
      !['PENDING', 'PARTIALLY_FILLED'].includes(String(order.status))
    ) {
      await markOutboxEventProcessed(client, eventKey);
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    const marketResult = await client.query(
      `SELECT base_asset_id, quote_asset_id
       FROM markets
       WHERE id = $1`,
      [result.marketId],
    );
    const market = marketResult.rows[0];
    if (!market) {
      throw new PermanentMessageError(
        `Market ${result.marketId} not found while finalizing`,
      );
    }

    const filledQty = new Big(String(order.filled_qty));
    let unlockAmount: Big;
    let unlockAsset: string | number;
    let finalStatus: 'FILLED' | 'CANCELLED';

    if (order.side === 'BUY') {
      const spentResult = await client.query(
        `SELECT COALESCE(ROUND(SUM(price * quantity), 8), 0::numeric) AS spent
         FROM trades
         WHERE buyer_order_id = $1 AND market_id = $2`,
        [result.orderId, result.marketId],
      );
      const quoteBudget = new Big(String(order.quote_amount));
      const spent = new Big(String(spentResult.rows[0]?.spent ?? '0'));

      if (spent.gt(quoteBudget)) {
        throw new Error(`Market buy order ${result.orderId} exceeded its quote budget`);
      }

      unlockAmount = quoteBudget.minus(spent);
      unlockAsset = market.quote_asset_id;
      finalStatus =
        filledQty.gt('0') && unlockAmount.eq('0') ? 'FILLED' : 'CANCELLED';
    } else if (order.side === 'SELL') {
      unlockAmount = new Big(String(order.qty)).minus(filledQty);
      if (unlockAmount.lt('0')) {
        throw new Error(`Market sell order ${result.orderId} was overfilled`);
      }
      unlockAsset = market.base_asset_id;
      finalStatus =
        filledQty.gt('0') && unlockAmount.eq('0') ? 'FILLED' : 'CANCELLED';
    } else {
      throw new PermanentMessageError('Market order has an invalid side');
    }

    if (unlockAmount.gt('0')) {
      const balanceResult = await client.query(
        `UPDATE balances
         SET locked_amount = locked_amount - $1::numeric
         WHERE user_id = $2 AND asset_id = $3
           AND locked_amount >= $1::numeric`,
        [unlockAmount.toString(), result.userId, unlockAsset],
      );
      if (balanceResult.rowCount !== 1) {
        throw new Error(
          `Reserved funds for market order ${result.orderId} could not be released`,
        );
      }
    }

    await client.query(
      `UPDATE orders
       SET qty = CASE WHEN side = 'BUY' THEN filled_qty ELSE qty END,
           status = $1
       WHERE id = $2 AND user_id = $3 AND market_id = $4`,
      [finalStatus, result.orderId, result.userId, result.marketId],
    );

    await addNotificationOutbox(
      client,
      `notification:market-order:${result.orderId}`,
      'MARKET_ORDER_COMPLETED',
      {
        orderId: result.orderId,
        marketId: result.marketId,
        status: finalStatus,
      },
    );
    await markOutboxEventProcessed(client, eventKey);

    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('[DB_WORKER] Market-order rollback failed:', rollbackError);
      }
    }
    console.error('[DB_WORKER] Failed to finalize market order:', error);
    throw error;
  } finally {
    client.release();
  }
}

export async function persistCancellation(
  cancel: CancelPayload,
  eventKey?: string,
): Promise<void> {
  const client = await dbPool.connect();
  let transactionOpen = false;

  try {
    await client.query('BEGIN');
    transactionOpen = true;

    const orderResult = await client.query(
      `SELECT id, user_id, side, type, status, market_id, price, qty, filled_qty
       FROM orders
       WHERE id = $1 AND user_id = $2 AND market_id = $3
       FOR UPDATE`,
      [cancel.orderId, cancel.userId, cancel.marketId],
    );
    const order = orderResult.rows[0];

    if (
      !order ||
      order.type !== 'LIMIT' ||
      !['PENDING', 'PARTIALLY_FILLED'].includes(String(order.status))
    ) {
      await markOutboxEventProcessed(client, eventKey);
      await client.query('COMMIT');
      transactionOpen = false;
      return;
    }

    const marketResult = await client.query(
      `SELECT base_asset_id, quote_asset_id
       FROM markets
       WHERE id = $1`,
      [cancel.marketId],
    );
    const market = marketResult.rows[0];
    if (!market) {
      throw new PermanentMessageError(
        `Market ${cancel.marketId} not found while cancelling`,
      );
    }

    const remainingQty = new Big(String(order.qty)).minus(
      String(order.filled_qty),
    );
    if (remainingQty.lt('0')) {
      throw new Error(`Order ${cancel.orderId} has invalid filled quantity`);
    }

    if (remainingQty.gt('0')) {
      const unlockAmount =
        order.side === 'BUY'
          ? new Big(String(order.price)).times(remainingQty)
          : remainingQty;
      const unlockAsset =
        order.side === 'BUY' ? market.quote_asset_id : market.base_asset_id;

      const balanceResult = await client.query(
        `UPDATE balances
         SET locked_amount = locked_amount - $1::numeric
         WHERE user_id = $2 AND asset_id = $3
           AND locked_amount >= $1::numeric`,
        [unlockAmount.toString(), cancel.userId, unlockAsset],
      );

      if (balanceResult.rowCount !== 1) {
        throw new Error(
          `Reserved funds for order ${cancel.orderId} could not be unlocked`,
        );
      }
    }

    await client.query(
      `UPDATE orders
       SET status = 'CANCELLED'
       WHERE id = $1 AND user_id = $2 AND market_id = $3`,
      [cancel.orderId, cancel.userId, cancel.marketId],
    );

    await addNotificationOutbox(
      client,
      `notification:cancel:${cancel.orderId}`,
      'ORDER_CANCELLED',
      {
        orderId: cancel.orderId,
        marketId: cancel.marketId,
      },
    );
    await markOutboxEventProcessed(client, eventKey);

    await client.query('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('[DB_WORKER] Cancellation rollback failed:', rollbackError);
      }
    }
    console.error('[DB_WORKER] Failed to cancel order:', error);
    throw error;
  } finally {
    client.release();
  }
}

async function processTradeMessage(message: StreamMessage): Promise<void> {
  const [messageId, fields] = message;
  const eventKey = getField(fields, 'eventId');
  const tradeRaw = getField(fields, 'tradeData');
  const cancelRaw = getField(fields, 'cancelData');
  const marketResultRaw = getField(fields, 'marketOrderResult');

  if (tradeRaw) {
    await persistTradeToDB(
      parsePayload<TradePayload>(tradeRaw, 'Trade'),
      eventKey,
    );
  } else if (cancelRaw) {
    await persistCancellation(
      parsePayload<CancelPayload>(cancelRaw, 'Cancellation'),
      eventKey,
    );
  } else if (marketResultRaw) {
    await finalizeMarketOrder(
      parsePayload<MarketOrderResultPayload>(
        marketResultRaw,
        'Market-order result',
      ),
      eventKey,
    );
  } else {
    throw new PermanentMessageError(
      `Trade stream message ${messageId} has no recognized payload`,
    );
  }

  await redisClient.call('XACK', TRADE_STREAM, DB_GROUP, messageId);
}

async function deadLetterMessage(
  message: StreamMessage,
  error: Error,
): Promise<void> {
  const [messageId, fields] = message;
  await redisClient.xadd(
    DEAD_LETTER_STREAM,
    '*',
    'sourceStream',
    TRADE_STREAM,
    'sourceId',
    messageId,
    'fields',
    JSON.stringify(fields),
    'error',
    error.message.slice(0, 2000),
  );
  const eventKey = getField(fields, 'eventId');
  if (eventKey) {
    await dbPool.query(
      `UPDATE outbox_events
       SET processed_at = COALESCE(processed_at, CURRENT_TIMESTAMP)
       WHERE event_key = $1`,
      [eventKey],
    );
  }
  await redisClient.call('XACK', TRADE_STREAM, DB_GROUP, messageId);
}

async function readClaimedTradeMessages(): Promise<StreamMessage[]> {
  const result = (await redisClient.call(
    'XAUTOCLAIM',
    TRADE_STREAM,
    DB_GROUP,
    CONSUMER_NAME,
    String(CLAIM_IDLE_MS),
    '0-0',
    'COUNT',
    String(BATCH_SIZE),
  )) as [string, StreamMessage[], string[]];

  return Array.isArray(result?.[1]) ? result[1] : [];
}

async function readNewTradeMessages(): Promise<StreamMessage[]> {
  const result = await redisClient.call(
    'XREADGROUP',
    'GROUP',
    DB_GROUP,
    CONSUMER_NAME,
    'COUNT',
    String(BATCH_SIZE),
    'BLOCK',
    '5000',
    'STREAMS',
    TRADE_STREAM,
    '>',
  );

  return asStreamMessages(result);
}

async function processTradeStream(): Promise<void> {
  while (!shuttingDown && !leaseClient) {
    try {
      await acquireDbWorkerLease();
      if (shuttingDown || !leaseClient) return;
      await ensureConsumerGroup();
      break;
    } catch (error) {
      if (shuttingDown) return;
      console.error('[DB_WORKER] Startup failed; retrying in 2s:', error);
      await releaseDbWorkerLease();
      await sleep(2000);
    }
  }

  if (shuttingDown || !leaseClient) return;
  console.log(`[DB_WORKER] Consuming ${TRADE_STREAM} as ${CONSUMER_NAME}.`);

  while (!shuttingDown) {
    try {
      const pending = await readClaimedTradeMessages();
      const messages = pending.length > 0 ? pending : await readNewTradeMessages();

      for (const message of messages) {
        if (shuttingDown) break;

        try {
          await processTradeMessage(message);
        } catch (error) {
          if (error instanceof PermanentMessageError) {
            console.error('[DB_WORKER] Moving invalid message to dead-letter stream:', error.message);
            await deadLetterMessage(message, error);
          } else {
            console.error(
              '[DB_WORKER] Settlement failed; message remains pending for retry:',
              error,
            );
            await sleep(1000);
            break;
          }
        }
      }
    } catch (error) {
      if (shuttingDown) break;
      console.error('[DB_WORKER] Stream consumer failed:', error);
      await sleep(1000);
    }
  }
}

async function shutdownDbWorker(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[DB_WORKER] Received ${signal}; shutting down gracefully.`);

  try {
    if (workerTask) {
      await workerTask;
    }

    await releaseDbWorkerLease();

    try {
      await redisClient.quit();
    } catch {
      redisClient.disconnect();
    }
    await stopHealthServer();
    await dbPool.end();
    process.exit(0);
  } catch (error) {
    console.error('[DB_WORKER] Shutdown failed:', error);
    process.exit(1);
  }
}

if (process.env.NODE_ENV !== 'test') {
  startHealthServer();
  process.on('SIGTERM', () => void shutdownDbWorker('SIGTERM'));
  process.on('SIGINT', () => void shutdownDbWorker('SIGINT'));
  const task = processTradeStream();
  workerTask = task;
  void task.catch((error: unknown) => {
    console.error('[DB_WORKER] Fatal startup error:', error);
    process.exit(1);
  });
}
