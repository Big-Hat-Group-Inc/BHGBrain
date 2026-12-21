import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PayloadRefreshScheduler } from './payload-refresh.js';
import type { PayloadRefreshResult } from './index.js';

const result = (overrides: Partial<PayloadRefreshResult> = {}): PayloadRefreshResult =>
  ({ refreshed: 0, drifted: 0, deferred: 0, failed: 0, error: null, ...overrides });

describe('PayloadRefreshScheduler (refresh-vector-payload-after-reads)', () => {
  const refreshStalePayloads = vi.fn<(options?: { signal?: AbortSignal }) => Promise<PayloadRefreshResult>>();
  const logger = { info: vi.fn(), warn: vi.fn() };
  let scheduler: PayloadRefreshScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    refreshStalePayloads.mockReset().mockResolvedValue(result());
    logger.info.mockReset();
    logger.warn.mockReset();
    scheduler = new PayloadRefreshScheduler({ refreshStalePayloads }, logger, 1_000);
  });

  afterEach(() => {
    scheduler.stop();
    vi.useRealTimers();
  });

  it('does nothing until started, then runs at every interval', async () => {
    expect(scheduler.getState()).toEqual({ armed: false, last_run_at: null, failure: null });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refreshStalePayloads).not.toHaveBeenCalled();

    scheduler.start();
    scheduler.start(); // once is enough
    expect(scheduler.getState().armed).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(refreshStalePayloads).toHaveBeenCalledTimes(3);
    expect(scheduler.getState().last_run_at).not.toBeNull();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('never has two runs at the same time', async () => {
    let finish = (): void => {};
    refreshStalePayloads.mockImplementation(() => new Promise(resolve => { finish = () => resolve(result()); }));
    scheduler.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshStalePayloads).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshStalePayloads).toHaveBeenCalledTimes(2);
  });

  it('tells a run under way to stop, and starts no other', async () => {
    let finish = (): void => {};
    refreshStalePayloads.mockImplementation(() => new Promise(resolve => { finish = () => resolve(result()); }));
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    const { signal } = refreshStalePayloads.mock.calls[0]![0]!;
    expect(signal!.aborted).toBe(false);
    scheduler.stop();
    expect(signal!.aborted).toBe(true);
    finish();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshStalePayloads).toHaveBeenCalledTimes(1);
    expect(scheduler.getState().armed).toBe(false);
  });

  it('shows a failure in its state until a run succeeds, and logs each once', async () => {
    refreshStalePayloads.mockResolvedValue(result({ failed: 2, error: 'connection refused' }));
    scheduler.start();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(scheduler.getState()).toMatchObject({ armed: true, failure: 'connection refused' });
    expect(logger.warn.mock.calls).toEqual([[{ event: 'payload_refresh_failed', error: 'connection refused' }]]);

    refreshStalePayloads.mockRejectedValueOnce(new Error('database is locked')).mockResolvedValue(result({ refreshed: 2 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(scheduler.getState().failure).toBe('database is locked');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(scheduler.getState().failure).toBeNull();
    expect(logger.info.mock.calls).toEqual([[{ event: 'payload_refresh_recovered' }]]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('logs when it finds vectors that need reconciliation', async () => {
    refreshStalePayloads.mockResolvedValueOnce(result({ drifted: 1 }));
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'payload_refresh_found_drift', drifted: 1 }));
  });
});
