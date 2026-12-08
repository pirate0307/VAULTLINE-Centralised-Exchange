import Big from 'big.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  call: vi.fn(),
  xadd: vi.fn(),
}));

vi.mock('../config/db.js', () => ({
  dbPool: { connect: mocks.connect },
}));

vi.mock('../config/redis.js', () => ({
  redisClient: {
    call: mocks.call,
    xadd: mocks.xadd,
  },
}));

import {
  finalizeMarketOrder,
  persistCancellation,
  persistTradeToDB,
} from './db-worker.js';

describe('database worker settlement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not settle balances or create fills for a duplicate trade event', async () => {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM markets')) {
        return {
          rows: [
            {
              id: 2,
              symbol: 'ETH/USDT',
              base_asset_id: 4,
              quote_asset_id: 11,
              price_precision: 2,
              qty_precision: 5,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('WHERE id = ANY($1::int[])')) {
        return {
          rows: [
            {
              id: 20,
              user_id: 17,
              stock_id: 4,
              market_id: 2,
              side: 'BUY',
              type: 'LIMIT',
              price: '100',
              qty: '1',
              quote_amount: null,
              filled_qty: '0',
              status: 'PENDING',
            },
            {
              id: 21,
              user_id: 18,
              stock_id: 4,
              market_id: 2,
              side: 'SELL',
              type: 'LIMIT',
              price: '100',
              qty: '1',
              quote_amount: null,
              filled_qty: '0',
              status: 'PENDING',
            },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('vaultline-book')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SELECT id FROM trades')) {
        return { rows: [{ id: 90 }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in duplicate-trade test: ${sql}`);
    });
    mocks.connect.mockResolvedValue({ query, release: vi.fn() });

    await persistTradeToDB({
      buyerId: '17',
      sellerId: '18',
      marketId: '2',
      price: '100',
      qty: '0.1',
      buyerOrderId: '20',
      sellerOrderId: '21',
    });

    expect(query).toHaveBeenCalledWith('COMMIT');
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO fills'))).toBe(
      false,
    );
    expect(
      query.mock.calls.some(([sql]) => sql.includes('UPDATE balances')),
    ).toBe(false);
    expect(
      query.mock.calls.some(([sql]) => sql.includes('INSERT INTO outbox_events')),
    ).toBe(false);
  });

  it('rounds cumulative buyer spend once so split fills stay within the reservation', async () => {
    let fillCount = 0;
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM markets')) {
        return {
          rows: [
            {
              id: 2,
              symbol: 'ETH/USDT',
              base_asset_id: 4,
              quote_asset_id: 11,
              price_precision: 8,
              qty_precision: 8,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('WHERE id = ANY($1::int[])')) {
        return {
          rows: [
            {
              id: 20,
              user_id: 17,
              stock_id: 4,
              market_id: 2,
              side: 'BUY',
              type: 'LIMIT',
              price: '0.00000006',
              qty: '0.5',
              quote_amount: null,
              filled_qty: ['0', '0.1', '0.2', '0.3', '0.4'][fillCount],
              status: fillCount === 0 ? 'PENDING' : 'PARTIALLY_FILLED',
            },
            {
              id: 21 + fillCount,
              user_id: 18 + fillCount,
              stock_id: 4,
              market_id: 2,
              side: 'SELL',
              type: 'LIMIT',
              price: '0.00000006',
              qty: '0.1',
              quote_amount: null,
              filled_qty: '0',
              status: 'PENDING',
            },
          ],
          rowCount: 2,
        };
      }
      if (sql.includes('vaultline-book')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SELECT id FROM trades')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('SUM(price * quantity)')) {
        return {
          rows: [
            {
              spent: [
                '0',
                '0.000000006',
                '0.000000012',
                '0.000000018',
                '0.000000024',
              ][fillCount],
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO trades')) {
        fillCount += 1;
        return { rows: [{ id: 90 + fillCount }], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO fills')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE orders')) {
        return { rows: [], rowCount: 2 };
      }
      if (sql.includes('UPDATE balances')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO balances')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('outbox_events')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in rounding test: ${sql}`);
    });
    mocks.connect.mockResolvedValue({ query, release: vi.fn() });

    for (let fill = 0; fill < 5; fill += 1) {
      await persistTradeToDB({
        buyerId: '17',
        sellerId: String(18 + fill),
        marketId: '2',
        price: '0.00000006',
        qty: '0.1',
        buyerOrderId: '20',
        sellerOrderId: String(21 + fill),
      });
    }

    const buyerDebits = query.mock.calls
      .filter(
        ([sql, params]) =>
          sql.includes('UPDATE balances') && params?.[2] === '17',
      )
      .map(([, params]) => new Big(String(params?.[0])).toFixed(8));
    expect(buyerDebits).toEqual([
      '0.00000001',
      '0.00000000',
      '0.00000001',
      '0.00000000',
      '0.00000001',
    ]);

    const sellerCredits = query.mock.calls
      .filter(
        ([sql, params]) =>
          sql.includes('INSERT INTO balances') && params?.[1] === 11,
      )
      .map(([, params]) => new Big(String(params?.[2])).toFixed(8));
    expect(sellerCredits).toEqual([
      '0.00000001',
      '0.00000000',
      '0.00000001',
      '0.00000000',
      '0.00000001',
    ]);
  });

  it('unlocks only the remaining quote reservation when cancelling a buy', async () => {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM orders')) {
        return {
          rows: [
            {
              id: 30,
              user_id: 17,
              side: 'BUY',
              type: 'LIMIT',
              status: 'PARTIALLY_FILLED',
              market_id: 2,
              price: '100',
              qty: '2',
              filled_qty: '0.5',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM markets')) {
        return {
          rows: [{ base_asset_id: 4, quote_asset_id: 11 }],
          rowCount: 1,
        };
      }
      if (sql.includes('UPDATE balances')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE orders')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO outbox_events')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in cancellation test: ${sql}`);
    });
    mocks.connect.mockResolvedValue({ query, release: vi.fn() });

    await persistCancellation({
      orderId: '30',
      userId: '17',
      marketId: '2',
    });

    const unlock = query.mock.calls.find(([sql]) =>
      sql.includes('UPDATE balances'),
    );
    expect(unlock?.[1]).toEqual(['150', '17', 11]);
    expect(query).toHaveBeenCalledWith('COMMIT');
    expect(
      query.mock.calls.some(([sql]) => sql.includes('INSERT INTO outbox_events')),
    ).toBe(true);
  });

  it('settles a market buy and releases its unspent quote budget', async () => {
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM orders')) {
        return {
          rows: [
            {
              id: 45,
              user_id: 17,
              market_id: 2,
              side: 'BUY',
              type: 'MARKET',
              qty: '0',
              quote_amount: '25',
              filled_qty: '0.2',
              status: 'PARTIALLY_FILLED',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM markets')) {
        return {
          rows: [{ base_asset_id: 4, quote_asset_id: 11 }],
          rowCount: 1,
        };
      }
      if (sql.includes('ROUND(SUM(price * quantity), 8)')) {
        return { rows: [{ spent: '20' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE balances')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('UPDATE orders')) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO outbox_events')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL in market-finalization test: ${sql}`);
    });
    mocks.connect.mockResolvedValue({ query, release: vi.fn() });

    await finalizeMarketOrder({
      orderId: '45',
      userId: '17',
      marketId: '2',
    });

    const unlock = query.mock.calls.find(([sql]) =>
      sql.includes('UPDATE balances'),
    );
    expect(unlock?.[1]).toEqual(['5', '17', 11]);
    const finalOrderUpdate = query.mock.calls.find(([sql]) =>
      sql.includes('UPDATE orders'),
    );
    expect(finalOrderUpdate?.[1]).toEqual(['CANCELLED', '45', '17', '2']);
    expect(query).toHaveBeenCalledWith('COMMIT');
    expect(
      query.mock.calls.some(([sql]) => sql.includes('INSERT INTO outbox_events')),
    ).toBe(true);
  });

  it('does not release funds again when a market result is replayed', async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM orders')) {
        return {
          rows: [
            {
              type: 'MARKET',
              status: 'CANCELLED',
            },
          ],
          rowCount: 1,
        };
      }
      throw new Error(`Unexpected SQL in replay test: ${sql}`);
    });
    mocks.connect.mockResolvedValue({ query, release: vi.fn() });

    await finalizeMarketOrder({
      orderId: '45',
      userId: '17',
      marketId: '2',
    });

    expect(query.mock.calls.some(([sql]) => sql.includes('UPDATE balances'))).toBe(
      false,
    );
    expect(query.mock.calls.some(([sql]) => sql.includes('INSERT INTO outbox_events'))).toBe(
      false,
    );
    expect(query).toHaveBeenCalledWith('COMMIT');
  });
});
