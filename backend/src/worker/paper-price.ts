import Big from 'big.js';

function places(precision: number): number {
  if (!Number.isInteger(precision)) return 8;
  return Math.min(8, Math.max(0, precision));
}

export function paperExecutionPrice(input: {
  side: 'BUY' | 'SELL';
  limitPrice: string;
  marketPrice: string;
  pricePrecision: number;
}): string | null {
  let market: Big;
  let limit: Big;
  try {
    market = new Big(input.marketPrice);
    limit = new Big(input.limitPrice);
  } catch {
    return null;
  }

  if (!market.gt('0') || !limit.gt('0')) return null;

  const price = market.round(places(input.pricePrecision), Big.roundHalfUp);
  if (!price.gt('0')) return null;
  if (input.side === 'BUY' && price.gt(limit)) return null;
  if (input.side === 'SELL' && price.lt(limit)) return null;
  return price.toFixed();
}

export function paperFillQuantity(
  qty: string,
  filled: string,
  qtyPrecision: number,
): string | null {
  let remaining: Big;
  try {
    remaining = new Big(qty).minus(filled);
  } catch {
    return null;
  }

  const quantity = remaining.round(places(qtyPrecision), Big.roundDown);
  if (!quantity.gt('0')) return null;
  return quantity.toFixed();
}
