import errors from '@tryghost/errors';
import { normalizeMailgunMessageId } from '../../mailgun/mailgun-message-id';
import { buildRecipientMessageId } from '../../mailgun/mailgun-recipient-message-id';
import {
  createRecipientVariables,
  getHtmlEscapedIds,
  replaceTokensWithRecipientVariables,
} from '../../mailgun/mailgun-recipient-variables';
import { EmailProviderError, type EmailProviderFailure } from '../errors';
import type { EmailSender, MessageResult } from '../sending';
import {
  mailgunTags,
  type MailgunApiClient,
  type MailgunMessage,
  type MailgunProviderOptions,
  type RecipientData,
} from './mailgun-api';
import { MAILGUN_REMOVABLE_SUPPRESSIONS } from './mailgun-suppression-gateway';

const HELP_URL = 'https://docs.ghost.org/newsletters/#bulk-email-configuration';

/** The sender only sends, so it takes only the client's sending methods */
type MailgunSenderOptions = Omit<MailgunProviderOptions, 'mailgunClient'> & {
  mailgunClient: Pick<
    MailgunApiClient,
    'isConfigured' | 'getBatchSize' | 'getTargetDeliveryWindow' | 'send' | 'sendSingle'
  >;
};

/**
 * Sends Ghost's email through Mailgun. It wraps `MailgunClient`, which still builds every request,
 * and turns Ghost's replacement tokens into Mailgun recipient variables. Every send is one request,
 * so a failed request fails every recipient in it.
 */
export function createMailgunSender(options: MailgunSenderOptions): EmailSender {
  const assertConfigured = () => {
    if (!options.mailgunClient.isConfigured()) {
      throw notConfiguredError();
    }
  };

  /**
   * Sends one request, and turns its failure into an `EmailProviderError`, shaped for how the
   * caller reports it (see `ReportedAs`).
   */
  const request = async (
    sendRequest: () => Promise<{ id: string | null } | null>,
    { reportedAs }: { reportedAs: ReportedAs },
  ): Promise<{ id: string | null }> => {
    let response: { id: string | null } | null;
    try {
      response = await sendRequest();
    } catch (err) {
      if (isMailgunRejection(err)) {
        throw providerError(err, { reportedAs });
      }
      throw unexpectedError(err, { reportedAs });
    }
    if (response === null) {
      throw notConfiguredError();
    }
    return response;
  };

  const send = (
    message: MailgunMessage,
    recipientData: RecipientData,
    requestOptions: { reportedAs: ReportedAs },
  ) => request(() => options.mailgunClient.send(message, recipientData, []), requestOptions);

  return {
    name: 'mailgun',
    capabilities: {
      scheduledDelivery: true,
      fallbackDomain: true,
      removableSuppressions: MAILGUN_REMOVABLE_SUPPRESSIONS,
      // Events can appear this late in Mailgun's event API; email analytics re-checks this window
      eventConsistencyWindowMs: 30 * 60 * 1000,
    },

    isConfigured: () => options.mailgunClient.isConfigured(),
    getMaximumRecipients: () => options.mailgunClient.getBatchSize(),
    getMaximumMessages: () => options.mailgunClient.getBatchSize(),
    getTargetDeliveryWindow: () => options.mailgunClient.getTargetDeliveryWindow(),

    async sendBatch(email, sendOptions) {
      assertConfigured();
      assertAtMost(email.recipients.length, options.mailgunClient.getBatchSize());

      const htmlEscapedIds = getHtmlEscapedIds(email.replacementDefinitions);
      const recipientData: RecipientData = {};
      for (const recipient of email.recipients) {
        recipientData[recipient.email] = createRecipientVariables(
          recipient.replacements,
          htmlEscapedIds,
        );
      }

      // Recipient variables are keyed by address, so a repeated address would collapse into one
      const actual = Object.keys(recipientData).length;
      const expected = sendOptions.expectedRecipientCount;
      if (expected !== undefined && actual !== expected) {
        throw options.recipientVerificationError(
          email.emailId,
          'provider_payload_count',
          {
            batch_id: sendOptions.batchId,
            expected,
            actual,
          },
          { countMismatch: true },
        );
      }

      const response = await send(
        {
          subject: email.subject,
          html: replaceTokensWithRecipientVariables(
            email.html,
            email.replacementDefinitions,
            'html',
          ),
          plaintext: replaceTokensWithRecipientVariables(
            email.plaintext,
            email.replacementDefinitions,
            'plaintext',
          ),
          from: email.from,
          replyTo: email.replyTo ?? undefined,
          tags: mailgunTags(options.config, 'newsletters'),
          id: email.emailId ?? undefined,
          domainOverride: email.domainOverride,
          track_opens: sendOptions.openTrackingEnabled,
          deliveryTime: sendOptions.deliveryTime,
          buildRecipientMessageId: ({ recipientEmail, domain }) =>
            buildRecipientMessageId({
              emailId: email.emailId,
              recipientEmail,
              domain,
            }),
        },
        recipientData,
        { reportedAs: 'saved' },
      );

      // A response without an id, which Mailgun never sends, fails the batch as Ghost always has
      if (response.id !== null && typeof response.id !== 'string') {
        throw unexpectedError(
          { message: 'Mailgun accepted the batch without returning a message id' },
          { reportedAs: 'saved' },
        );
      }

      return {
        messageId: response.id === null ? null : normalizeMailgunMessageId(response.id),
        providerBatchId: null,
      };
    },

    async sendMessages(batch) {
      assertConfigured();
      assertAtMost(batch.recipients.length, options.mailgunClient.getBatchSize());

      const keyByAddress = new Map<string, string>();
      const keys = new Set<string>();
      const lowercaseAddresses = new Set<string>();
      for (const { key, email } of batch.recipients) {
        if (keys.has(key) || lowercaseAddresses.has(email.toLowerCase())) {
          throw new errors.IncorrectUsageError({
            message: 'A message batch cannot include a key or an address twice',
          });
        }
        keys.add(key);
        lowercaseAddresses.add(email.toLowerCase());
        keyByAddress.set(email, key);
      }

      const htmlEscapedIds = getHtmlEscapedIds(batch.replacementDefinitions);
      const recipientData: RecipientData = {};
      for (const recipient of batch.recipients) {
        recipientData[recipient.email] = createRecipientVariables(
          recipient.replacements,
          htmlEscapedIds,
        );
      }

      // Built from the key, so a retry gives each recipient the Message-Id it had before
      const messageIdByAddress = new Map<string, string>();
      await send(
        {
          subject: replaceTokensWithRecipientVariables(
            batch.subject,
            batch.replacementDefinitions,
            'subject',
          ),
          html: replaceTokensWithRecipientVariables(
            batch.html,
            batch.replacementDefinitions,
            'html',
          ),
          plaintext: replaceTokensWithRecipientVariables(
            batch.plaintext,
            batch.replacementDefinitions,
            'plaintext',
          ),
          from: batch.from,
          replyTo: batch.replyTo ?? undefined,
          tags: mailgunTags(options.config, 'automations'),
          track_opens: batch.trackOpens,
          buildRecipientMessageId: ({ recipientEmail, domain }) => {
            const messageId = buildRecipientMessageId({
              emailId: keyByAddress.get(recipientEmail),
              recipientEmail,
              domain,
            });
            messageIdByAddress.set(recipientEmail, messageId);
            return messageId;
          },
        },
        recipientData,
        { reportedAs: 'logged' },
      );

      return new Map(
        batch.recipients.map(({ key, email }): [string, MessageResult] => {
          const messageId = messageIdByAddress.get(email);
          if (messageId === undefined) {
            throw new errors.InternalServerError({ message: `No Message-Id was built for ${key}` });
          }
          return [key, { status: 'accepted', messageId }];
        }),
      );
    },

    async sendSingle(email) {
      assertConfigured();

      const message: MailgunMessage = {
        subject: email.subject,
        html: email.html,
        plaintext: email.plaintext,
        from: email.from,
        replyTo: email.replyTo ?? undefined,
        tags: mailgunTags(options.config, 'gifts'),
        disable_tracking: true,
      };
      // A plain message: one recipient needs none of a batch's recipient variables
      const response = await request(() => options.mailgunClient.sendSingle(message, email.to), {
        reportedAs: 'logged',
      });
      const messageId =
        typeof response.id === 'string' ? normalizeMailgunMessageId(response.id) : '';
      if (!messageId) {
        throw new EmailProviderError({
          provider: 'mailgun',
          failure: 'outcome-unknown',
          message: 'Mailgun accepted the email without returning a message id',
          statusCode: null,
          providerCode: null,
        });
      }

      return { messageId };
    },
  };
}

/** What mailgun.js rejects with */
type MailgunApiError = { status?: unknown; message?: unknown; details?: unknown };

/** axios codes for a request that did get a response, used when it had no status text */
const RESPONSE_CODES = new Set(['ERR_BAD_REQUEST', 'ERR_BAD_RESPONSE']);

/**
 * The status Mailgun answered with, or null when it didn't answer. mailgun.js reports a request
 * that got no response, such as a timeout or a dropped connection, as status 400 with the network
 * error's code, such as `ETIMEDOUT` or `ECONNRESET`, as its message.
 */
export function responseStatus(error: MailgunApiError): number | null {
  if (
    typeof error.message === 'string' &&
    /^(E[A-Z]+|ERR_[A-Z_]+)$/.test(error.message) &&
    !RESPONSE_CODES.has(error.message)
  ) {
    return null;
  }
  return typeof error.status === 'number' ? error.status : null;
}

/**
 * Mailgun accepted nothing when it answered with an error status. A timeout or a dropped
 * connection, or a gateway timeout, leaves open whether it accepted the request.
 */
export function failureForStatus(statusCode: number | null): EmailProviderFailure {
  if (statusCode === null || statusCode === 408 || statusCode === 504) {
    return 'outcome-unknown';
  }
  if (statusCode === 429 || statusCode >= 500) {
    return 'transient';
  }
  return 'permanent';
}

/**
 * How the caller reports a failed send, which decides what its error carries. A newsletter batch's
 * error is `saved` as the batch's error: it keeps the request in its details, and no cause, as it
 * always has. Automation and gift errors are `logged`: they keep Mailgun's own error as their
 * cause, for its stack and details, and never the request, which the logger would write out.
 */
type ReportedAs = 'saved' | 'logged';

/**
 * Keeps the status, context and details Ghost has always saved for a refused Mailgun request. The
 * status is the one mailgun.js reported, even for a request that got no response, while `failure`
 * goes by the response Mailgun actually gave.
 *
 * A saved error's details still hold the refused request, which holds every recipient's address
 * and values, because a failed newsletter batch has always saved them as its `error_data`.
 */
function providerError(
  { error, messageData }: MailgunRejection,
  { reportedAs }: { reportedAs: ReportedAs },
): EmailProviderError {
  const reportedStatus = typeof error.status === 'number' ? error.status : null;
  return new EmailProviderError({
    provider: 'mailgun',
    failure: failureForStatus(responseStatus(error)),
    message: errorMessage(error),
    statusCode: reportedStatus,
    providerCode: null,
    context: `Mailgun Error ${error.status}: ${error.details}`,
    help: HELP_URL,
    ...(reportedAs === 'saved'
      ? { errorDetails: JSON.stringify({ error, messageData }) }
      : { err: asError(error) }),
  });
}

/**
 * Something other than Mailgun refusing the request, such as the client failing on its own. Ghost
 * has always saved these with the error's message, its context or "Mailgun Error", and no status.
 * Whether the request reached Mailgun isn't known.
 */
function unexpectedError(
  err: unknown,
  { reportedAs }: { reportedAs: ReportedAs },
): EmailProviderError {
  const error: { message?: unknown; details?: unknown; context?: unknown } =
    typeof err === 'object' && err !== null ? err : {};
  return new EmailProviderError({
    provider: 'mailgun',
    failure: 'outcome-unknown',
    message: errorMessage(error),
    statusCode: null,
    providerCode: null,
    context: typeof error.context === 'string' && error.context ? error.context : 'Mailgun Error',
    ...(reportedAs === 'logged' ? { err: asError(err) } : {}),
  });
}

/** The original error, when there is one, so a logged error keeps its stack */
function asError(value: unknown): Error | undefined {
  return value instanceof Error ? value : undefined;
}

/** The error's message and details, or "Mailgun Error" when it has no message */
function errorMessage(error: { message?: unknown; details?: unknown }): string {
  const message =
    typeof error.message === 'string' && error.message ? error.message : 'Mailgun Error';
  const details = typeof error.details === 'string' && error.details ? `: ${error.details}` : '';
  return `${message}${details}`.slice(0, 2000);
}

function notConfiguredError(): EmailProviderError {
  return new EmailProviderError({
    provider: 'mailgun',
    failure: 'permanent',
    message: 'Mailgun is not configured',
    statusCode: null,
    providerCode: null,
    help: HELP_URL,
  });
}

function assertAtMost(count: number, maximum: number) {
  if (count > maximum) {
    throw new errors.IncorrectUsageError({
      message: `Mailgun only supports sending to ${maximum} recipients at a time`,
    });
  }
}

/** What `MailgunClient.send` rejects with when Mailgun refuses a request */
type MailgunRejection = { error: MailgunApiError; messageData: unknown };

function isMailgunRejection(err: unknown): err is MailgunRejection {
  return (
    typeof err === 'object' &&
    err !== null &&
    'error' in err &&
    'messageData' in err &&
    typeof err.error === 'object' &&
    err.error !== null
  );
}
