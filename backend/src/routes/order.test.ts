import bcrypt from 'bcryptjs';
import cookieParser from 'cookie-parser';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../config/db.js', () => ({
  dbPool: {
    connect: mocks.connect,
    query: mocks.query,
  },
}));

import orderRoutes from './order.js';

const jwtSecret = 'test-only-secret-with-at-least-32-chars';
const accountPassword = 'test-password';
const passwordHash = bcrypt.hashSync(accountPassword, 4);
process.env.JWT_SECRET = jwtSecret;

const app = express();
app.use(cookieParser());
app.use(express.json());
app.use('/api/orders', orderRoutes);

function authenticatedRequest() {
  const token = jwt.sign({}, jwtSecret, { subject: '17' });
  return request(app)
    .post('/api/orders')
    .set('Cookie', `vaultline_token=${token}`);
}

function configurePlacementMocks(balance: string, locked = '0') {
  const clientQuery = vi.fn(async (sql: string, _params?: unknown[]) => {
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
    if (sql.includes('FROM balances')) {
      return {
        rows: [{ total_amount: balance, locked_amount: locked }],
        rowCount: 1,
      };
    }
    if (sql.includes('INSERT INTO orders')) {
      return { rows: [{ id: 77 }], rowCount: 1 };
    }
    if (sql.includes('UPDATE balances')) {
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO outbox_events')) {
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`Unexpected SQL in order route test: ${sql}`);
  });
  mocks.connect.mockResolvedValue({
    query: clientQuery,
    release: vi.fn(),
  });
  return clientQuery;
}

describe('authenticated spot order route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.JWT_SECRET = jwtSecret;
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('password_hash')) {
        return { rows: [{ password_hash: passwordHash }], rowCount: 1 };
      }
      throw new Error(`Unexpected pool SQL in order route test: ${sql}`);
    });
  });

  it('rejects unauthenticated order requests', async () => {
    const response = await request(app)
      .post('/api/orders')
      .send({
        marketId: 2,
        price: '1652.70',
        qty: '0.1',
        side: 'BUY',
        type: 'LIMIT',
      });

    expect(response.status).toBe(401);
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it.each([
    ['BUY', '1000', '200', 11],
    ['SELL', '1', '0.1', 4],
  ] as const)('reserves the correct market asset for %s orders', async (
    side,
    balance,
    expectedLock,
    expectedAssetId,
  ) => {
    const clientQuery = configurePlacementMocks(balance);
    const response = await authenticatedRequest()
      .send({
        marketId: 2,
        price: '100',
        qty: side === 'BUY' ? '2' : '0.1',
        side,
        type: 'LIMIT',
        password: accountPassword,
      });

    expect(response.status).toBe(201);
    const reservation = clientQuery.mock.calls.find(([sql]) =>
      sql.includes('UPDATE balances'),
    );
    expect(reservation?.[1]).toEqual([expectedLock, '17', expectedAssetId]);

    const outboxInsert = clientQuery.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO outbox_events'),
    );
    expect(outboxInsert?.[1]?.[0]).toBe('order:77');
    expect(JSON.parse(String(outboxInsert?.[1]?.[1]))).toMatchObject({
      id: '77',
      userId: '17',
      marketId: '2',
      type: 'LIMIT',
      side,
    });
    expect(clientQuery).toHaveBeenCalledWith('COMMIT');
  });

  it('rejects insufficient balance without creating an outbox event', async () => {
    const clientQuery = configurePlacementMocks('0');
    const response = await authenticatedRequest()
      .send({
        marketId: 2,
        price: '100',
        qty: '2',
        side: 'BUY',
        type: 'LIMIT',
        password: accountPassword,
      });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('Insufficient available balance');
    expect(clientQuery).toHaveBeenCalledWith('ROLLBACK');
    expect(
      clientQuery.mock.calls.some(([sql]) => sql.includes('INSERT INTO outbox_events')),
    ).toBe(false);
  });

  it('atomically records a market-buy order and its outbox event', async () => {
    const clientQuery = configurePlacementMocks('100');
    const response = await authenticatedRequest().send({
      marketId: 2,
      quoteAmount: '25.50',
      side: 'BUY',
      type: 'MARKET',
      password: accountPassword,
    });

    expect(response.status).toBe(201);
    const reservation = clientQuery.mock.calls.find(([sql]) =>
      sql.includes('UPDATE balances'),
    );
    expect(reservation?.[1]).toEqual(['25.5', '17', 11]);

    const outboxInsert = clientQuery.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO outbox_events'),
    );
    expect(JSON.parse(String(outboxInsert?.[1]?.[1]))).toMatchObject({
      type: 'MARKET',
      side: 'BUY',
      qty: '0',
      quoteAmount: '25.50',
      marketId: '2',
    });
  });

  it('reserves base quantity for a market sell', async () => {
    const clientQuery = configurePlacementMocks('1');
    const response = await authenticatedRequest().send({
      marketId: 2,
      qty: '0.125',
      side: 'SELL',
      type: 'MARKET',
      password: accountPassword,
    });

    expect(response.status).toBe(201);
    const reservation = clientQuery.mock.calls.find(([sql]) =>
      sql.includes('UPDATE balances'),
    );
    expect(reservation?.[1]).toEqual(['0.125', '17', 4]);

    const outboxInsert = clientQuery.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO outbox_events'),
    );
    expect(JSON.parse(String(outboxInsert?.[1]?.[1]))).toMatchObject({
      type: 'MARKET',
      side: 'SELL',
      qty: '0.125',
      marketId: '2',
    });
  });

  it('rejects a market buy without a quote-currency budget', async () => {
    const response = await authenticatedRequest().send({
      marketId: 2,
      qty: '0.1',
      side: 'BUY',
      type: 'MARKET',
    });

    expect(response.status).toBe(400);
    expect(mocks.connect).not.toHaveBeenCalled();
  });
});
