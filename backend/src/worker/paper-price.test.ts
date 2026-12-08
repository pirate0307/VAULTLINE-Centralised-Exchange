import { describe, expect, it } from 'vitest';
import { paperExecutionPrice, paperFillQuantity } from './paper-price.js';

describe('paper execution price', () => {
  it('buys when the Binance price is at or below the limit', () => {
    expect(
      paperExecutionPrice({
        side: 'BUY',
        limitPrice: '5000',
        marketPrice: '612.4',
        pricePrecision: 2,
      }),
    ).toBe('612.4');
    expect(
      paperExecutionPrice({
        side: 'BUY',
        limitPrice: '612.4',
        marketPrice: '612.4',
        pricePrecision: 2,
      }),
    ).toBe('612.4');
  });

  it('leaves a buy resting when Binance is above the limit', () => {
    expect(
      paperExecutionPrice({
        side: 'BUY',
        limitPrice: '500',
        marketPrice: '612.4',
        pricePrecision: 2,
      }),
    ).toBeNull();
  });

  it('sells when the Binance price is at or above the limit', () => {
    expect(
      paperExecutionPrice({
        side: 'SELL',
        limitPrice: '500',
        marketPrice: '612.4',
        pricePrecision: 2,
      }),
    ).toBe('612.4');
  });

  it('leaves a sell resting when Binance is below the limit', () => {
    expect(
      paperExecutionPrice({
        side: 'SELL',
        limitPrice: '700',
        marketPrice: '612.4',
        pricePrecision: 2,
      }),
    ).toBeNull();
  });

  it('keeps the execution price inside the market precision and the limit', () => {
    expect(
      paperExecutionPrice({
        side: 'BUY',
        limitPrice: '600',
        marketPrice: '600.004',
        pricePrecision: 2,
      }),
    ).toBe('600');
    expect(
      paperExecutionPrice({
        side: 'SELL',
        limitPrice: '600',
        marketPrice: '599.996',
        pricePrecision: 2,
      }),
    ).toBe('600');
  });

  it('fills the unfilled remainder', () => {
    expect(paperFillQuantity('2', '0.5', 8)).toBe('1.5');
    expect(paperFillQuantity('1', '1', 8)).toBeNull();
  });
});
