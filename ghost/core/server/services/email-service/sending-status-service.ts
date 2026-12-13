import type { Knex } from 'knex';
import { camelKeys } from '#support/objects';
import type { EmailProviderName } from '../../lib/email-providers/provider';
import {
  DbBatchProviderRow,
  DbBatchSendingRow,
  DbEmailSendingRow,
  StoredSendingStatus,
} from './sending-status-schema';
import {
  buildSendingStatus,
  isRetryable,
  reusesBatches,
  unavailableBatchProvider,
  type EmailSendingStatus,
  type SendingBatch,
} from './sending-status';

export type { EmailSendingStatus } from './sending-status';

export type RetryEligibility =
  | 'retryable'
  | 'not-failed'
  | 'unknown-outcome'
  | { blockedBy: 'provider-unavailable'; provider: EmailProviderName };

export class SendingStatusService {
  #knex: Knex;
  #getActiveProvider: () => EmailProviderName;

  constructor({
    knex,
    getActiveProvider,
  }: {
    knex: Knex;
    /** The provider Ghost sends with now */
    getActiveProvider: () => EmailProviderName;
  }) {
    this.#knex = knex;
    this.#getActiveProvider = getActiveProvider;
  }

  async statusFor(emailId: string): Promise<EmailSendingStatus | null> {
    const row = await this.#knex('emails')
      .select('id', 'status', 'email_count', 'preflight_email_count', 'prepared_at', 'updated_at')
      .where('id', emailId)
      .first();

    if (!row) {
      return null;
    }

    const email = DbEmailSendingRow.parse(row);
    // Completion persists the verified submitted count. Emails with null
    // preflight_email_count, or batches submitted before submission counts were
    // recorded, retain their intended count. Neither needs aggregation once finished.
    const batches =
      email.status === 'submitted'
        ? []
        : await this.#batchesFor(emailId, email.preflight_email_count !== null);

    const sending = buildSendingStatus(
      {
        status: email.status,
        recipientCount: email.email_count,
        // The sending job saves the email when it takes its status lock, so updated_at
        // stands in for the attempt start that Ghost does not record.
        attemptStartedAt: email.updated_at,
      },
      batches,
    );
    if (
      sending.status === 'failed' &&
      sending.retryable &&
      (await this.#unavailableProvider(email.id, email.prepared_at !== null))
    ) {
      // The email's error says why when the send job stopped for this reason
      return { id: email.id, sending: { ...sending, retryable: false } };
    }
    return { id: email.id, sending };
  }

  /** The retry decision statusFor reports, without the recipient counts its progress needs. */
  async retryEligibilityFor(emailId: string): Promise<RetryEligibility> {
    const email = await this.#knex('emails')
      .select('status', 'prepared_at')
      .where('id', emailId)
      .first();

    if (!email) {
      return 'not-failed';
    }

    if (StoredSendingStatus.parse(email.status) !== 'failed') {
      return 'not-failed';
    }

    const batches = await this.#providerBatches(emailId);

    if (!isRetryable(batches.map((batch) => batch.status))) {
      return 'unknown-outcome';
    }
    const provider = this.#unavailableAmong(batches, email.prepared_at !== null);
    return provider ? { blockedBy: 'provider-unavailable', provider } : 'retryable';
  }

  async #unavailableProvider(emailId: string, prepared: boolean) {
    return this.#unavailableAmong(await this.#providerBatches(emailId), prepared);
  }

  #unavailableAmong(batches: DbBatchProviderRow[], prepared: boolean) {
    const providerBatches = batches.map((batch) => ({
      status: batch.status,
      emailProvider: batch.email_provider,
    }));
    return reusesBatches(prepared, providerBatches)
      ? unavailableBatchProvider(providerBatches, this.#getActiveProvider())
      : null;
  }

  async #providerBatches(emailId: string) {
    const rows = await this.#knex('email_batches')
      .distinct('status', 'email_provider')
      .where('email_id', emailId);
    return rows.map((row) => DbBatchProviderRow.parse(row));
  }

  async #batchesFor(emailId: string, recipientAccounting: boolean): Promise<SendingBatch[]> {
    if (recipientAccounting) {
      const rows = await this.#knex('email_batches')
        // Retain unknown intent so progress can use the email's saved total as
        // a lower bound instead of silently treating missing recipients as zero.
        .select('status', 'created_at', 'updated_at', 'recipient_count')
        // Both missing counts identify preparation-only deployments. A partially
        // missing pair is invalid and earns no verified submission progress.
        .select(
          this.#knex.raw(
            `CASE
              WHEN submitted_count IS NULL AND submission_excluded_count IS NULL
              THEN COALESCE(recipient_count, 0)
              ELSE COALESCE(submitted_count + submission_excluded_count, 0)
            END AS accounted_recipient_count`,
          ),
        )
        .where('email_id', emailId);
      return rows.map((batchRow) => camelKeys(DbBatchSendingRow.parse(batchRow)));
    }
    // Correlated per-batch count stays on the batch_id index; grouping recipients by email_id scans every recipient row.
    const recipientCount = this.#knex('email_recipients as recipient')
      .count('*')
      .whereRaw('recipient.batch_id = batch.id');
    const rows = await this.#knex('email_batches as batch')
      .select('batch.status', 'batch.created_at', 'batch.updated_at')
      .select(recipientCount.as('recipient_count'))
      .where('batch.email_id', emailId);

    return rows.map((batchRow) => camelKeys(DbBatchSendingRow.parse(batchRow)));
  }
}
