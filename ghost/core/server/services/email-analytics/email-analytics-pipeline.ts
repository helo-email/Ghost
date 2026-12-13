import type { GhostLogger } from '@tryghost/logging';
import type { EmailProviderName } from '../../lib/email-providers/provider';
import type { EmailAnalyticsServiceWrapper } from './email-analytics-service-wrapper';

export type ProviderAnalytics = {
  provider: EmailProviderName;
  wrapper: EmailAnalyticsServiceWrapper;
  /** Whether the provider sent anything in the stream lately, so its events may still arrive */
  hasRecentSends: () => Promise<boolean>;
};

/**
 * One stream's analytics, read from each provider separately: the active provider, and any other
 * that sent in the stream lately, whose late events (opens, bounces) still need recording after a
 * switch. Each provider keeps its own cursor, so one's events never move another's.
 */
export class EmailAnalyticsPipeline {
  readonly #active: ProviderAnalytics;
  readonly #others: ReadonlyArray<ProviderAnalytics>;
  readonly #logging: Pick<GhostLogger, 'error'>;

  constructor({
    active,
    others,
    logging,
  }: {
    active: ProviderAnalytics;
    others: ReadonlyArray<ProviderAnalytics>;
    logging: Pick<GhostLogger, 'error'>;
  }) {
    this.#active = active;
    this.#others = others;
    this.#logging = logging;
  }

  /** The active provider's analytics, whose status the Admin API reports */
  get active(): EmailAnalyticsServiceWrapper {
    return this.#active.wrapper;
  }

  /** Fetches the active provider's events, then those of each provider still draining */
  async startFetch(): Promise<void> {
    await this.#active.wrapper.startFetch();
    for (const other of this.#others) {
      let draining: boolean;
      try {
        draining = await other.hasRecentSends();
      } catch (err) {
        this.#logging.error(
          err,
          `[EmailAnalytics] Could not check ${other.provider}'s recent sends`,
        );
        continue;
      }
      if (draining) {
        await other.wrapper.startFetch();
      }
    }
  }

  /** Schedules a backfill of this window from every provider */
  async schedule(window: { begin: Date; end: Date }): Promise<void> {
    for (const { wrapper } of this.#all()) {
      await wrapper.service.schedule(window);
    }
  }

  async cancelScheduled(): Promise<void> {
    for (const { wrapper } of this.#all()) {
      await wrapper.service.cancelScheduled();
    }
  }

  onPreStop(): void {
    for (const { wrapper } of this.#all()) {
      wrapper.onPreStop();
    }
  }

  onStart(): void {
    for (const { wrapper } of this.#all()) {
      wrapper.onStart();
    }
  }

  #all(): ReadonlyArray<ProviderAnalytics> {
    return [this.#active, ...this.#others];
  }
}
