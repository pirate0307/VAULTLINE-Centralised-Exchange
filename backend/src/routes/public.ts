import { Router, type Request, type Response } from 'express';
import { dbPool } from '../config/db.js';
import { ensureUserPublicIds } from '../auth/public-id.js';
import { loadRestingBook } from '../market/resting-book.js';

const router = Router();

router.get('/markets', async (_req: Request, res: Response) => {
  try {
    const marketsResult = await dbPool.query(
      `SELECT
         m.id AS "marketId",
         m.symbol,
         base.symbol AS "baseAsset",
         quote.symbol AS "quoteAsset",
         m.price_precision AS "pricePrecision",
         m.qty_precision AS "qtyPrecision",
         latest.price AS "lastPrice",
         latest.executed_at AS "lastTradeAt"
       FROM markets m
       JOIN stocks base ON base.id = m.base_asset_id
       JOIN stocks quote ON quote.id = m.quote_asset_id
       LEFT JOIN LATERAL (
         SELECT price, executed_at
         FROM trades
         WHERE market_id = m.id
         ORDER BY executed_at DESC
         LIMIT 1
       ) latest ON TRUE
       WHERE m.status = 'ACTIVE'
       ORDER BY m.symbol`,
    );
    res.status(200).json({ markets: marketsResult.rows });
  } catch (error) {
    console.error('Error fetching markets:', error);
    res.status(500).json({ error: 'Server error fetching markets' });
  }
});

router.get('/orderbook/:marketId', async (req: Request, res: Response) => {
  const marketId = Number(req.params.marketId);
  if (!Number.isSafeInteger(marketId) || marketId <= 0) {
    res.status(400).json({ error: 'A valid marketId is required' });
    return;
  }

  try {
    const marketResult = await dbPool.query(
      `SELECT id, symbol
       FROM markets
       WHERE id = $1 AND status = 'ACTIVE'`,
      [marketId],
    );
    const market = marketResult.rows[0];
    if (!market) {
      res.status(404).json({ error: 'Market not found' });
      return;
    }

    const book = await loadRestingBook(marketId);

    res.status(200).json({
      marketId,
      symbol: market.symbol,
      bids: book.bids,
      asks: book.asks,
    });
  } catch (error) {
    console.error('Error fetching order book:', error);
    res.status(500).json({ error: 'Server error fetching order book' });
  }
});

router.get('/trades/:marketId', async (req: Request, res: Response) => {
  const marketId = Number(req.params.marketId);
  if (!Number.isSafeInteger(marketId) || marketId <= 0) {
    res.status(400).json({ error: 'A valid marketId is required' });
    return;
  }

  try {
    const marketResult = await dbPool.query(
      `SELECT id, symbol
       FROM markets
       WHERE id = $1 AND status = 'ACTIVE'`,
      [marketId],
    );
    const market = marketResult.rows[0];
    if (!market) {
      res.status(404).json({ error: 'Market not found' });
      return;
    }

    await ensureUserPublicIds();
    const tradesResult = await dbPool.query(
      `SELECT t.price,
              t.quantity,
              t.executed_at,
              buyer.public_id AS "buyerId",
              seller.public_id AS "sellerId"
       FROM trades t
       JOIN users buyer ON buyer.id = t.buyer_id
       JOIN users seller ON seller.id = t.seller_id
       WHERE t.market_id = $1
       ORDER BY t.executed_at DESC
       LIMIT 50`,
      [marketId],
    );

    res.status(200).json({
      success: true,
      marketId,
      symbol: market.symbol,
      trades: tradesResult.rows,
    });
  } catch (error) {
    console.error('Error fetching trades:', error);
    res.status(500).json({ error: 'Server error fetching trades' });
  }
});

export default router;
