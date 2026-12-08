import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { dbPool } from '../config/db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

async function seedDatabase() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Development seed data must not be added in production');
  }

  const client = await dbPool.connect();

  try {
    await client.query('BEGIN');

    await client.query(
      `INSERT INTO stocks (title, symbol)
       VALUES
         ('Bitcoin', 'BTC'),
         ('Ethereum', 'ETH'),
         ('Tether', 'USDT'),
         ('Solana', 'SOL'),
         ('XRP', 'XRP'),
         ('BNB', 'BNB')
       ON CONFLICT (symbol) DO NOTHING`,
    );

    const assetsResult = await client.query(
      `SELECT id, symbol
       FROM stocks
       WHERE symbol IN ('BTC', 'ETH', 'USDT', 'SOL', 'XRP', 'BNB')`,
    );
    const assetIds = new Map<string, number>(
      assetsResult.rows.map((row: { id: number; symbol: string }) => [
        row.symbol,
        row.id,
      ]),
    );
    const btcId = assetIds.get('BTC');
    const ethId = assetIds.get('ETH');
    const usdtId = assetIds.get('USDT');
    const solId = assetIds.get('SOL');
    const xrpId = assetIds.get('XRP');
    const bnbId = assetIds.get('BNB');

    if (
      btcId === undefined ||
      ethId === undefined ||
      usdtId === undefined ||
      solId === undefined ||
      xrpId === undefined ||
      bnbId === undefined
    ) {
      throw new Error('Failed to resolve development assets for all spot markets');
    }

    await client.query(
      `INSERT INTO markets
         (symbol, base_asset_id, quote_asset_id, price_precision, qty_precision, status)
       VALUES
         ('BTC/USDT', $1, $6, 2, 6, 'ACTIVE'),
         ('ETH/USDT', $2, $6, 2, 5, 'ACTIVE'),
         ('SOL/USDT', $3, $6, 2, 3, 'ACTIVE'),
         ('XRP/USDT', $4, $6, 4, 1, 'ACTIVE'),
         ('BNB/USDT', $5, $6, 2, 3, 'ACTIVE')
       ON CONFLICT (symbol) DO UPDATE SET status = 'ACTIVE'`,
      [btcId, ethId, solId, xrpId, bnbId, usdtId],
    );

    await client.query('COMMIT');
    console.log('Development assets and spot markets are ready. No demo accounts were created.');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Development seeding failed:', error);
    process.exitCode = 1;
  } finally {
    client.release();
    await dbPool.end();
  }
}

void seedDatabase();
