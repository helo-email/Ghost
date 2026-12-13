import { z } from 'zod';
import type { EmailProviderName } from '../../lib/email-providers/provider';
import type { StoredSendingStatus } from './sending-status-schema';

const ETA_WINDOW_MS = 60_000;
const ETA_MIN_INTERVALS = 2;

export const SendingPhase = z.enum(['preparing', 'submitting']);
export type SendingPhase = z.infer<typeof SendingPhase>;

export const SendingProgress = z.object({
  completed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  estimatedSecondsRemaining: z.number().int().nonnegative().nullable(),
});
export type SendingProgress = z.infer<typeof SendingProgress>;

export const SendingStatus = z.discriminatedUnion('status', [
  z.object({ status: SendingPhase, progress: SendingProgress }),
  z.object({ status: z.literal('submitted'), progress: SendingProgress }),
  z.object({
    status: z.literal('failed'),
    progress: SendingProgress,
    failedDuring: SendingPhase,
    retryable: z.boolean(),
  }),
]);
export type SendingStatus = z.infer<typeof SendingStatus>;

export const EmailSendingStatus = z.object({
  id: z.string(),
  sending: SendingStatus,
});
export type EmailSendingStatus = z.infer<typeof EmailSendingStatus>;

/** The email as the derivation reads it: its stored status, the recipient count it expects, and when the current attempt started. */
export interface SendingEmail {
  status: StoredSendingStatus;
  recipientCount: number;
  attemptStartedAt: Date | null;
}

export interface SendingBatch {
  status: StoredSendingStatus;
  recipientCount: number | null;
  createdAt: Date;
  updatedAt: Date;
  accountedRecipientCount?: number;
}

type BatchSample = { recipientCount: number; timestamp: number };

export function buildSendingStatus(email: SendingEmail, batches: SendingBatch[]): SendingStatus {
  // Submitted is terminal: every batch was accepted, so the email's own recipient count is the
  // answer and the batch aggregation below, which describes a send still in progress, does not apply.
  if (email.status === 'submitted') {
    return {
      status: 'submitted',
      progress: {
        completed: email.recipientCount,
        total: email.recipientCount,
        estimatedSecondsRemaining: 0,
      },
    };
  }

  const phase: SendingPhase = batches.some((batch) => batch.status !== 'pending')
    ? 'submitting'
    : 'preparing';
  const attemptStartedAt = email.attemptStartedAt?.getTime() ?? null;

  const preparedCount = sumRecipients(batches);
  const completedBatches =
    phase === 'preparing' ? batches : batches.filter((batch) => batch.status === 'submitted');
  const completed = completedBatches.reduce(
    (sum, batch) => sum + completedRecipients(batch, phase),
    0,
  );
  const hasUnknownRecipients = batches.some((batch) => batch.recipientCount === null);
  const total =
    phase === 'preparing' || hasUnknownRecipients
      ? Math.max(email.recipientCount, preparedCount)
      : preparedCount;

  if (email.status === 'failed') {
    return {
      status: 'failed',
      progress: { completed, total, estimatedSecondsRemaining: null },
      failedDuring: phase,
      retryable: isRetryable(batches.map((batch) => batch.status)),
    };
  }

  const failedThisAttempt = batches.filter((batch) => failedDuringAttempt(batch, attemptStartedAt));
  const remaining = total - completed - sumRecipients(failedThisAttempt);
  const samples = completedBatches.map((batch) => ({
    recipientCount: completedRecipients(batch, phase),
    timestamp: (phase === 'preparing' ? batch.createdAt : batch.updatedAt).getTime(),
  }));

  return {
    status: phase,
    progress: {
      completed,
      total,
      estimatedSecondsRemaining: estimateSecondsRemaining({
        remaining,
        samples,
        attemptStartedAt,
      }),
    },
  };
}

// A submitting batch may already have been accepted by the provider.
export function isRetryable(batchStatuses: StoredSendingStatus[]): boolean {
  return !batchStatuses.includes('submitting');
}

/** A batch as the provider check reads it. A batch from before Ghost recorded providers is Mailgun's */
export interface ProviderBatch {
  status: StoredSendingStatus;
  emailProvider: EmailProviderName | null;
}

/**
 * The provider an unsent batch was prepared for, when that isn't the active provider. Ghost sends a
 * batch only through its own provider: a failed batch may have been partly accepted, and Mailgun's
 * and Helo's batch sizes and payloads differ. So such a batch waits until its provider is active
 * again.
 */
export function unavailableBatchProvider(
  batches: ReadonlyArray<ProviderBatch>,
  activeProvider: EmailProviderName,
): EmailProviderName | null {
  for (const batch of batches) {
    const provider = batch.emailProvider ?? 'mailgun';
    if ((batch.status === 'pending' || batch.status === 'failed') && provider !== activeProvider) {
      return provider;
    }
  }
  return null;
}

/**
 * Whether a retry sends the email's existing batches. An email whose preparation never finished
 * has only pending batches, which a retry discards and prepares again for the active provider
 */
export function reusesBatches(prepared: boolean, batches: ReadonlyArray<ProviderBatch>): boolean {
  return prepared || batches.some((batch) => batch.status !== 'pending');
}

/** Each provider's name as a site owner sees it */
const EMAIL_PROVIDER_LABELS: Readonly<Record<EmailProviderName, string>> = {
  mailgun: 'Mailgun',
  helo: 'Helo',
};

/** Why an email's remaining batches can't be sent, as the site owner reads it */
export function providerUnavailableMessage(provider: EmailProviderName): string {
  const label = EMAIL_PROVIDER_LABELS[provider];
  return `This newsletter's remaining emails were prepared for ${label}, which is no longer your email provider. Switch back to ${label} to send them.`;
}

function sumRecipients(batches: SendingBatch[]): number {
  return batches.reduce((sum, batch) => sum + (batch.recipientCount ?? 0), 0);
}

function completedRecipients(batch: SendingBatch, phase: SendingPhase): number {
  return phase === 'submitting'
    ? (batch.accountedRecipientCount ?? batch.recipientCount ?? 0)
    : (batch.recipientCount ?? 0);
}

// A batch that fails is only retried together with its email, so within an attempt it is finished work.
function failedDuringAttempt(batch: SendingBatch, attemptStartedAt: number | null): boolean {
  return (
    batch.status === 'failed' &&
    attemptStartedAt !== null &&
    batch.updatedAt.getTime() >= attemptStartedAt
  );
}

function estimateSecondsRemaining({
  remaining,
  samples,
  attemptStartedAt,
}: {
  remaining: number;
  samples: BatchSample[];
  attemptStartedAt: number | null;
}): number | null {
  if (remaining <= 0) {
    return 0;
  }

  const sorted = samples
    .filter(
      (sample) =>
        sample.recipientCount > 0 &&
        (attemptStartedAt === null || sample.timestamp >= attemptStartedAt),
    )
    .sort((a, b) => a.timestamp - b.timestamp);

  // Coalesce completions sharing a timestamp so database timestamp precision does
  // not turn their recipients into zero-duration samples or make row order matter.
  const completions: BatchSample[] = [];
  for (const sample of sorted) {
    const previous = completions.at(-1);
    if (previous?.timestamp === sample.timestamp) {
      previous.recipientCount += sample.recipientCount;
    } else {
      completions.push({ ...sample });
    }
  }

  // Three distinct timestamps provide two measured intervals for an initial rate.
  if (completions.length < ETA_MIN_INTERVALS + 1) {
    return null;
  }

  // Include the baseline at or before the last minute so the first interval's
  // recipients have their full elapsed time. Sparse sends still need two intervals.
  const cutoff = completions[completions.length - 1].timestamp - ETA_WINDOW_MS;
  let baseline = completions.length - 1;
  while (baseline > 0 && completions[baseline].timestamp > cutoff) {
    baseline -= 1;
  }
  const window = completions.slice(
    Math.max(0, Math.min(baseline, completions.length - ETA_MIN_INTERVALS - 1)),
  );

  // Measure combined throughput across the window, including overlapping workers.
  // The first completion is only the baseline: its recipients were processed
  // before the measured time span.
  const seconds = (window[window.length - 1].timestamp - window[0].timestamp) / 1000;
  const recipients = window.slice(1).reduce((sum, sample) => sum + sample.recipientCount, 0);
  return Math.ceil((remaining * seconds) / recipients);
}
