import { dbPool } from '../config/db.js';
import { ensureUserPublicIds } from '../auth/public-id.js';

export type BookOrder = {
  orderId: string;
  price: string;
  totalQty: string;
  userId: string;
};

const BOOK_USER = 'vaultline-book';

export async function loadRestingBook(marketId: number): Promise<{
  bids: BookOrder[];
  asks: BookOrder[];
}> {
  await ensureUserPublicIds();
  const result = await dbPool.query(
    `SELECT o.id,
            o.side,
            o.price::text AS price,
            (o.qty - o.filled_qty)::text AS total_qty,
            u.public_id
     FROM orders o
     JOIN users u ON u.id = o.user_id
     WHERE o.market_id = $1
       AND o.type = 'LIMIT'
       AND o.status IN ('PENDING', 'PARTIALLY_FILLED')
       AND o.qty > o.filled_qty
       AND u.username <> $2
     ORDER BY o.price DESC, o.created_at ASC, o.id ASC`,
    [marketId, BOOK_USER],
  );

  const bids: BookOrder[] = [];
  const asks: BookOrder[] = [];
  for (const row of result.rows) {
    const order = {
      orderId: String(row.id),
      price: String(row.price),
      totalQty: String(row.total_qty),
      userId: String(row.public_id ?? '').trim(),
    };
    if (row.side === 'BUY') bids.push(order);
    else asks.push(order);
  }

  const highestFirst = (left: BookOrder, right: BookOrder) => {
    const leftPrice = Number(left.price);
    const rightPrice = Number(right.price);
    if (leftPrice === rightPrice) return 0;
    return rightPrice > leftPrice ? 1 : -1;
  };

  return {
    bids: bids.sort(highestFirst).slice(0, 80),
    asks: asks.sort(highestFirst).slice(0, 80),
  };
}
