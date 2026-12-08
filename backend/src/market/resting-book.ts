import { dbPool } from '../config/db.js';

export type DepthLevel = { price: string; totalQty: string };

const BOOK_USER = 'vaultline-book';

export async function loadRestingBook(marketId: number): Promise<{
  bids: DepthLevel[];
  asks: DepthLevel[];
}> {
  const result = await dbPool.query(
    `SELECT o.side,
            o.price::text AS price,
            SUM(o.qty - o.filled_qty)::text AS total_qty
     FROM orders o
     JOIN users u ON u.id = o.user_id
     WHERE o.market_id = $1
       AND o.type = 'LIMIT'
       AND o.status IN ('PENDING', 'PARTIALLY_FILLED')
       AND o.qty > o.filled_qty
       AND u.username <> $2
     GROUP BY o.side, o.price
     ORDER BY o.price DESC`,
    [marketId, BOOK_USER],
  );

  const bids: DepthLevel[] = [];
  const asks: DepthLevel[] = [];
  for (const row of result.rows) {
    const level = {
      price: String(row.price),
      totalQty: String(row.total_qty),
    };
    if (row.side === 'BUY') bids.push(level);
    else asks.push(level);
  }

  return {
    bids: bids.slice(0, 40),
    asks: asks.reverse().slice(0, 40),
  };
}
