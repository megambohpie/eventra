import { describe, expect, it } from 'vitest';
import { pickPrepStage } from './warehouse';

const p = (status: 'OPEN' | 'VERIFIED' | 'DISPATCHED', picked: number, verified: number) => ({
  status,
  required: 3,
  picked,
  verified,
});

describe('pickPrepStage', () => {
  it('membedakan tahap persiapan pick list', () => {
    expect(pickPrepStage(p('OPEN', 0, 0))).toBe('NOT_STARTED');
    expect(pickPrepStage(p('OPEN', 2, 0))).toBe('PICKING');
    expect(pickPrepStage(p('OPEN', 3, 1))).toBe('NEEDS_VERIFY');
    expect(pickPrepStage(p('VERIFIED', 3, 3))).toBe('READY');
  });

  it('null setelah tahap persiapan selesai', () => {
    expect(pickPrepStage(p('DISPATCHED', 3, 3))).toBeNull();
  });
});
