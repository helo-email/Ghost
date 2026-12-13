import type { Knex } from 'knex';
import { z } from 'zod';
import type { GhostLogger } from '@tryghost/logging';
import { DbDate, toDatabaseDate } from '#support/database';
import type { BatchOutcomeSource } from '../../lib/email-providers/batch-outcomes';
import type { ProviderEmailEvent } from '../../lib/email-providers/events';
import type { BatchEventProcessor } from './batch-event-processor';
import { EventProcessingResult } from './event-processing-result';

/**
 * Helo may not find a broadcast it accepted as `delayed` until its offline recovery creates it,
 * so a 404 is retried for this long after the batch was submitted
 */
const NOT_FOUND_GRACE_MS = 24 * 60 * 60 * 1000;
/** How long after submission Ghost keeps waiting for a broadcast to finish */
const UNFINISHED_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

const UnreconciledBatch = z.object({
  id: z.string(),
  email_id: z.string(),
  helo_broadcast_id: z.string(),
  // The batch's last write, which marked it submitted
  updated_at: DbDate,
});
type UnreconciledBatch = z.output<typeof UnreconciledBatch>;

export type HeloBroadcastReconcilerOptions = {
  knex: Knex;
  /** Helo's outcome source, or null while Ghost has no Helo provider to read from */
  getBatchOutcomes: () => BatchOutcomeSource | null;
  /** The newsletter event processor, so failures are stored as Mailgun's failure events are */
  eventProcessor: BatchEventProcessor;
  logging: Pick<GhostLogger, 'info' | 'warn' | 'error'>;
  now?: () => Date;
};

/**
 * Records the failures Helo reports only on a finished broadcast: recipients it dropped as
 * suppressed, and messages it couldn't build. Each submitted Helo batch is read once its broadcast
 * has finished, then marked reconciled, and so is one Ghost has given up waiting for.
 */
export class HeloBroadcastReconciler {
  readonly #knex: Knex;
  readonly #getBatchOutcomes: () => BatchOutcomeSource | null;
  readonly #eventProcessor: BatchEventProcessor;
  readonly #logging: Pick<GhostLogger, 'info' | 'warn' | 'error'>;
  readonly #now: () => Date;
  #running = false;
  #stopping = false;

  constructor({
    knex,
    getBatchOutcomes,
    eventProcessor,
    logging,
    now = () => new Date(),
  }: HeloBroadcastReconcilerOptions) {
    this.#knex = knex;
    this.#getBatchOutcomes = getBatchOutcomes;
    this.#eventProcessor = eventProcessor;
    this.#logging = logging;
    this.#now = now;
  }

  /** Reconciles every submitted Helo batch whose broadcast has finished. Skips a tick that overlaps */
  async reconcile(): Promise<void> {
    const outcomes = this.#getBatchOutcomes();
    if (!outcomes || this.#running) {
      return;
    }
    this.#running = true;
    try {
      for (const batch of await this.#unreconciledBatches()) {
        if (this.#stopping) {
          return;
        }
        try {
          await this.#reconcileBatch(outcomes, batch);
        } catch (err) {
          // The batch stays unreconciled and is read again on the next tick
          this.#logging.error(
            err,
            `[EmailAnalytics] Could not reconcile email batch ${batch.id} with Helo broadcast ${batch.helo_broadcast_id}`,
          );
        }
      }
    } finally {
      this.#running = false;
    }
  }

  /** Stops a running reconciliation before its next batch, when shutdown begins */
  onPreStop(): void {
    this.#stopping = true;
  }

  onStart(): void {
    this.#stopping = false;
  }

  async #unreconciledBatches(): Promise<UnreconciledBatch[]> {
    const rows = await this.#knex('email_batches')
      .select('id', 'email_id', 'helo_broadcast_id', 'updated_at')
      .where('email_provider', 'helo')
      .where('status', 'submitted')
      .whereNotNull('helo_broadcast_id')
      .whereNull('helo_reconciled_at')
      .orderBy('updated_at');
    return rows.map((row) => UnreconciledBatch.parse(row));
  }

  async #reconcileBatch(outcomes: BatchOutcomeSource, batch: UnreconciledBatch): Promise<void> {
    const outcome = await outcomes.readOutcome(batch.helo_broadcast_id);
    const waitedMs = this.#now().getTime() - batch.updated_at.getTime();

    if (outcome.status === 'not-found') {
      if (waitedMs > NOT_FOUND_GRACE_MS) {
        await this.#giveUp(batch, 'Helo still has no broadcast for it a day after it was sent');
      }
      return;
    }
    if (outcome.status === 'unfinished') {
      if (waitedMs > UNFINISHED_LIMIT_MS) {
        await this.#giveUp(
          batch,
          'its Helo broadcast was still unfinished a week after it was sent',
        );
      }
      return;
    }

    if (outcome.failures.length > 0) {
      const events: ProviderEmailEvent[] = outcome.failures.map((failure) => ({
        id: failure.id,
        type: 'failed',
        severity: 'permanent',
        recipientEmail: failure.recipientEmail,
        emailId: batch.email_id,
        providerId: null,
        timestamp: outcome.acceptedAt,
        error: failure.error,
        suppressed: failure.suppressed,
      }));
      const result = new EventProcessingResult();
      await this.#eventProcessor.processBatch(events, result, {});
      await this.#eventProcessor.aggregate?.({
        includeOpenedEvents: false,
        processingResult: result,
        isFinal: true,
      });
    }
    if (outcome.unattributedFailureCount > 0) {
      this.#logging.warn(
        `[EmailAnalytics] Helo broadcast ${batch.helo_broadcast_id} for email batch ${batch.id} reported ${outcome.unattributedFailureCount} failures without their recipients, which Ghost can't record`,
      );
    }
    await this.#markReconciled(batch);
    this.#logging.info(
      `[EmailAnalytics] Reconciled email batch ${batch.id} with Helo broadcast ${batch.helo_broadcast_id}: ${outcome.failures.length} failures recorded`,
    );
  }

  async #giveUp(batch: UnreconciledBatch, reason: string): Promise<void> {
    await this.#markReconciled(batch);
    this.#logging.error(
      `[EmailAnalytics] Gave up reconciling email batch ${batch.id} with Helo broadcast ${batch.helo_broadcast_id}: ${reason}. Failures and suppressions Helo reports for it are not recorded`,
    );
  }

  async #markReconciled(batch: UnreconciledBatch): Promise<void> {
    await this.#knex('email_batches')
      .where('id', batch.id)
      .whereNull('helo_reconciled_at')
      .update({ helo_reconciled_at: toDatabaseDate(this.#now()) });
  }
}
