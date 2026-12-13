import errors from '@tryghost/errors';
import type { EmailProviderName } from './provider';

/**
 * The `providerCode` of a send refused because every recipient is suppressed: the provider won't
 * deliver to the address, after a bounce, a complaint or an unsubscribe. Helo answers a
 * one-recipient send this way; Mailgun accepts it and reports the suppression later as an event.
 */
export const RECIPIENTS_SUPPRESSED = 'recipients_suppressed';

/**
 * `transient`: the provider accepted nothing, and the same request may succeed later.
 * `permanent`: the provider accepted nothing, and the same request will fail again.
 * `outcome-unknown`: the provider may have accepted it, such as after a timeout.
 */
export type EmailProviderFailure = 'transient' | 'permanent' | 'outcome-unknown';

/**
 * Why a provider didn't accept a send. Callers branch on `failure`, never on which provider
 * failed. `errorDetails` is the provider's own diagnostics, which a failed newsletter batch saves
 * as its `error_data`.
 */
export class EmailProviderError extends errors.EmailError {
  readonly provider: EmailProviderName;
  readonly failure: EmailProviderFailure;
  /** The provider's own code for the failure, if it gave one */
  readonly providerCode: string | null;

  constructor({
    provider,
    failure,
    message,
    statusCode,
    providerCode,
    context,
    help,
    errorDetails,
    err,
  }: {
    provider: EmailProviderName;
    failure: EmailProviderFailure;
    message: string;
    statusCode: number | null;
    providerCode: string | null;
    context?: string;
    help?: string;
    /** JSON. Mailgun's still holds the request it refused; see the Mailgun sender */
    errorDetails?: string;
    err?: Error;
  }) {
    super({
      message,
      statusCode: statusCode ?? undefined,
      context,
      help,
      errorDetails,
      err,
      code: 'BULK_EMAIL_SEND_FAILED',
    });
    this.provider = provider;
    this.failure = failure;
    this.providerCode = providerCode;
  }

  /** The provider won't deliver to the recipient, so no retry of the same send can succeed */
  get recipientSuppressed(): boolean {
    return this.failure === 'permanent' && this.providerCode === RECIPIENTS_SUPPRESSED;
  }
}
