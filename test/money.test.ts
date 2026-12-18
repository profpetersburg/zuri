import { describe, expect, it } from 'vitest';
import { applyMarginE8, convertDown, crossRateE8, feeMinor, formatMinor, price, sendForReceive, toMinor } from '../src/server/domain/money.ts';
import { costAtMid } from '../src/server/domain/ledger.ts';
import { SANDBOX_USD_RATES } from '../src/server/providers/sandbox/index.ts';
import { ALLOWED, canMove, FINAL, STATUSES } from '../src/server/domain/transitions.ts';
import { namesMatch } from '../src/server/domain/monitoring.ts';

const pricing = { id: 'p', fee_fixed_minor: 99, fee_bps: 50, margin_bps: 50 };

describe('money', () => {
  it('parses amounts into minor units and rejects excess precision', () => {
    expect(toMinor('100', 'GBP')).toBe(10000);
    expect(toMinor('100.5', 'GBP')).toBe(10050);
    expect(toMinor('0.01', 'GBP')).toBe(1);
    expect(toMinor('1500', 'UGX')).toBe(1500);
    expect(() => toMinor('1.005', 'GBP')).toThrow();
    expect(() => toMinor('1.5', 'UGX')).toThrow();
    expect(() => toMinor('-1', 'GBP')).toThrow();
    expect(() => toMinor('1e5', 'GBP')).toThrow();
  });

  it('formats minor units', () => {
    expect(formatMinor(123456789, 'GBP')).toBe('1,234,567.89');
    expect(formatMinor(5000, 'UGX')).toBe('5,000');
  });

  it('computes fee as the larger of the fixed fee and the percentage', () => {
    expect(feeMinor(1000, 99, 50)).toBe(99);
    expect(feeMinor(100000, 99, 50)).toBe(500);
    expect(feeMinor(19801, 99, 50)).toBe(100); // rounds the percentage up
  });

  it('converts down to the payout precision', () => {
    const mid = crossRateE8(SANDBOX_USD_RATES, 'GBP', 'KES');
    const rate = applyMarginE8(mid, 50);
    const kes = convertDown(10000, rate, 'GBP', 'KES');
    expect(kes % 100).toBe(0); // KES pays out in whole shillings
    expect(kes).toBeLessThanOrEqual(Math.floor(100 * Number(rate) / 1e8) * 100);
    const ugx = convertDown(10000, applyMarginE8(crossRateE8(SANDBOX_USD_RATES, 'GBP', 'UGX'), 50), 'GBP', 'UGX');
    expect(Number.isInteger(ugx)).toBe(true);
  });

  it('finds the smallest send amount for a wanted receive amount', () => {
    for (const [to, want] of [['KES', 1_000_000], ['NGN', 5_000_000], ['UGX', 250_000], ['XOF', 33_000], ['GHS', 12_345]] as const) {
      const rate = applyMarginE8(crossRateE8(SANDBOX_USD_RATES, 'EUR', to), 50);
      const send = sendForReceive(want, rate, 'EUR', to);
      expect(convertDown(send, rate, 'EUR', to)).toBeGreaterThanOrEqual(want);
      expect(convertDown(send - 1, rate, 'EUR', to)).toBeLessThan(want);
    }
  });

  it('prices a transfer so the FX revenue is positive and the books balance', () => {
    const mid = crossRateE8(SANDBOX_USD_RATES, 'GBP', 'NGN');
    const p = price({ from: 'GBP', to: 'NGN', midE8: mid, pricing, sendMinor: 25000 });
    expect(p.totalMinor).toBe(p.sendMinor + p.feeMinor);
    const cost = costAtMid(p.receiveMinor, Number(p.midRateE8), 'GBP', 'NGN');
    expect(cost).toBeLessThan(p.sendMinor);
    expect(p.sendMinor - cost).toBeGreaterThan(0);
    expect(p.sendMinor - cost).toBeLessThan(p.sendMinor * 0.01);
  });
});

describe('state machine', () => {
  it('has a rule for every status and final states go nowhere', () => {
    for (const s of STATUSES) expect(ALLOWED[s]).toBeDefined();
    for (const s of FINAL) expect(ALLOWED[s]).toHaveLength(0);
  });
  it('only reaches delivered through a payout', () => {
    const into = STATUSES.filter((s) => canMove(s, 'delivered'));
    expect(into.sort()).toEqual(['payout_sent', 'payout_unknown']);
    expect(canMove('awaiting_payment', 'payout_sent')).toBe(false);
    expect(canMove('on_hold', 'payout_sent')).toBe(false);
  });
  it('only refunds before money is sent', () => {
    const into = STATUSES.filter((s) => canMove(s, 'refund_pending'));
    expect(into.sort()).toEqual(['on_hold', 'paid', 'payout_failed', 'screening']);
  });
});

describe('name matching', () => {
  it('matches reordered and partial names', () => {
    expect(namesMatch('Amina Wanjiku', 'WANJIKU AMINA')).toBe(true);
    expect(namesMatch('Amina W. Wanjiku', 'Amina Wanjiku')).toBe(true);
    expect(namesMatch('Kwame Mensah', 'Amina Wanjiku')).toBe(false);
  });
});
