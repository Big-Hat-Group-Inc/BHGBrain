import type { SchedulerState } from '../backup/scheduler.js';
import type { StorageManager } from './index.js';

const REFRESH_INTERVAL_MS = 60_000;

/**
 * Runs `StorageManager.refreshStalePayloads` once a minute for the lifetime of
 * a long-running server, so that what reads changed in SQLite (above all
 * `expires_at`) reaches the vector store's filters. With nothing to refresh, a
 * run is one lookup in an empty partial index. Not configurable: the only
 * deadline is a memory's expiry, which is days away. See
 * openspec/changes/refresh-vector-payload-after-reads.
 */
export class PayloadRefreshScheduler {
  private timer: NodeJS.Timeout | null = null;
  private abort: AbortController | null = null;
  private state: SchedulerState = { armed: false, last_run_at: null, failure: null };

  constructor(
    private storage: Pick<StorageManager, 'refreshStalePayloads'>,
    private logger?: {
      info: (obj: Record<string, unknown>) => void;
      warn: (obj: Record<string, unknown>) => void;
    },
    private intervalMs = REFRESH_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.abort) return;
    this.abort = new AbortController();
    this.state = { ...this.state, armed: true };
    this.scheduleNext();
  }

  /** Also ends a run under way before it touches the database again. */
  stop(): void {
    this.abort?.abort();
    this.abort = null;
    this.state = { ...this.state, armed: false };
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  getState(): SchedulerState {
    return { ...this.state };
  }

  private scheduleNext(): void {
    this.timer = setTimeout(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  private async runOnce(): Promise<void> {
    const signal = this.abort?.signal;
    if (!signal) return;
    let failure: string | null = null;
    try {
      const result = await this.storage.refreshStalePayloads({ signal });
      failure = result.error;
      if (result.drifted > 0) this.logger?.info({ event: 'payload_refresh_found_drift', ...result });
    } catch (err) {
      failure = (err as Error).message;
    }
    if (signal.aborted) return;
    // Once per outage, not once per minute of it.
    if (failure && !this.state.failure) this.logger?.warn({ event: 'payload_refresh_failed', error: failure });
    if (!failure && this.state.failure) this.logger?.info({ event: 'payload_refresh_recovered' });
    this.state = { ...this.state, last_run_at: new Date().toISOString(), failure };
    this.scheduleNext();
  }
}
