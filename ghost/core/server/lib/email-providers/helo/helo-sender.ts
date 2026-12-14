import crypto from 'node:crypto';
import errors from '@tryghost/errors';
import { parseMailbox } from '@tryghost/parse-email-address/mailbox';
import { EmailProviderError } from '../errors';
import {
  LIST_UNSUBSCRIBE_REPLACEMENT_ID,
  type EmailSender,
  type MessageRecipient,
  type MessageResult,
  type RecipientVerificationErrorFactory,
} from '../sending';
import {
  HELO_HELP_URL,
  HELO_STREAM_TAGS,
  heloChannelId,
  heloNotConfiguredError,
  heloProviderError,
  heloTags,
  type HeloApi,
  type HeloConfig,
  type MailAddress,
} from './helo-api';
import { HELO_REMOVABLE_SUPPRESSIONS } from './helo-suppression-gateway';
import { createTemplateData, toSimpleTemplate } from './helo-template';

/**
 * Helo has no recipient limit, only a 50 MB body, which holds 50,000 or more of Ghost's
 * recipients. 10,000 stays well below that, and makes a large send 10 times fewer requests than
 * Mailgun's 1,000.
 */
const DEFAULT_MAXIMUM_RECIPIENTS = 10_000;

/**
 * Automation emails are one request per recipient, so a call takes far fewer than a newsletter
 * batch, sent this many at a time
 */
const MAXIMUM_MESSAGES = 100;
const MESSAGE_CONCURRENCY = 10;

/** Helo's longest idempotency key */
const MAXIMUM_IDEMPOTENCY_KEY_LENGTH = 36;

/**
 * How long a channel's unsubscribe mode, once confirmed, is trusted. A newsletter's batches share
 * one check, and a channel moved back to Helo's own unsubscribes stops Ghost's sends within this.
 */
const CHANNEL_CHECK_MS = 5 * 60 * 1000;

/** The problem code Helo answers a marketing message with when its List-Unsubscribe isn't valid */
const UNSUBSCRIBE_HEADER_INVALID = 'unsubscribe_header_invalid';

/** Asks out-of-office and other auto-responders not to reply, as Ghost's Mailgun sends do */
const AUTO_REPLY_HEADERS: Readonly<Record<string, string>> = {
  'Auto-Submitted': 'auto-generated',
  'X-Auto-Response-Suppress': 'OOF, AutoReply',
};

export type HeloSenderOptions = {
  api: HeloApi;
  /** Ghost's config, for `bulkEmail.batchSize` */
  config: { get(key: string): unknown };
  recipientVerificationError: RecipientVerificationErrorFactory;
};

/**
 * Sends Ghost's email through Helo. A newsletter batch is one broadcast, and an automation email
 * one broadcast message per recipient, both with Ghost's replacement tokens as placeholders in
 * Helo's `simple` template mode. Marketing mail is only sent through a channel whose unsubscribe
 * mode passes Ghost's own List-Unsubscribe URL to recipients. A gift is one transactional send,
 * with no template and no tracking.
 */
export function createHeloSender({
  api,
  config,
  recipientVerificationError,
}: HeloSenderOptions): EmailSender {
  const requireConfig = (): HeloConfig => {
    const heloConfig = api.getConfig();
    if (!heloConfig) {
      throw heloNotConfiguredError();
    }
    return heloConfig;
  };

  const getMaximumRecipients = () => {
    const batchSize = config.get('bulkEmail:batchSize');
    return typeof batchSize === 'number' && batchSize > 0 ? batchSize : DEFAULT_MAXIMUM_RECIPIENTS;
  };

  let channelCheck: { key: string; expiresAt: number; result: Promise<void> } | null = null;

  /**
   * Refuses to send unless the channel's unsubscribe mode is `delegated` or `external`. Under
   * `helo`, Helo would replace Ghost's List-Unsubscribe URL with its own, and an unsubscribe would
   * apply to the whole channel, not the member's newsletter. A failed check isn't kept.
   */
  const checkChannel = ({ apiKey, baseUrl, channelId }: HeloConfig): Promise<void> => {
    const key = JSON.stringify([apiKey, baseUrl, channelId]);
    if (channelCheck?.key === key && channelCheck.expiresAt > Date.now()) {
      return channelCheck.result;
    }
    const result = readUnsubscribeMode(api).then(assertGhostUnsubscribes);
    channelCheck = { key, expiresAt: Date.now() + CHANNEL_CHECK_MS, result };
    result.catch(() => {
      if (channelCheck?.result === result) {
        channelCheck = null;
      }
    });
    return result;
  };

  return {
    name: 'helo',
    capabilities: {
      scheduledDelivery: false,
      fallbackDomain: false,
      removableSuppressions: HELO_REMOVABLE_SUPPRESSIONS,
      eventConsistencyWindowMs: 30 * 60 * 1000,
    },

    isConfigured: () => api.isConfigured(),
    getMaximumRecipients,
    getMaximumMessages: () => MAXIMUM_MESSAGES,
    // Helo paces a broadcast itself
    getTargetDeliveryWindow: () => 0,

    async sendBatch(email, sendOptions) {
      const heloConfig = requireConfig();
      if (sendOptions.deliveryTime) {
        throw new errors.IncorrectUsageError({
          message: 'Helo paces a broadcast itself, so it takes no delivery time',
        });
      }
      if (email.domainOverride) {
        throw new errors.IncorrectUsageError({
          message: "Helo sends from the channel's own domains, so it takes no domain override",
        });
      }
      const maximum = getMaximumRecipients();
      if (email.recipients.length > maximum) {
        throw new errors.IncorrectUsageError({
          message: `Helo takes at most ${maximum} recipients at a time`,
        });
      }
      // Helo sends one message per recipient, and never merges two with the same address
      const expected = sendOptions.expectedRecipientCount;
      const actual = email.recipients.length;
      if (expected !== undefined && actual !== expected) {
        throw recipientVerificationError(
          email.emailId,
          'provider_payload_count',
          { batch_id: sendOptions.batchId, expected, actual },
          { countMismatch: true },
        );
      }
      const listUnsubscribeUrls = email.recipients.map(requireListUnsubscribe);
      const from = toMailAddress(email.from);
      const replyTo = email.replyTo ? [toMailAddress(email.replyTo)] : undefined;

      await checkChannel(heloConfig);

      const templateData = createTemplateData(email.replacementDefinitions);
      const accepted = await api
        .sendBroadcast(
          {
            from,
            replyTo,
            template: toSimpleTemplate(email, email.replacementDefinitions),
            messages: email.recipients.map((recipient, index) => ({
              to: [{ email: recipient.email }],
              data: templateData(recipient.replacements),
              // Helo swaps in its own proxy URL, forwards a one-click unsubscribe to this one, and
              // adds List-Unsubscribe-Post
              headers: { 'List-Unsubscribe': `<${listUnsubscribeUrls[index]}>` },
            })),
            headers: AUTO_REPLY_HEADERS,
            // Metadata is encrypted in the message, where tags are written in plain text
            metadata: {
              ...(email.emailId ? { ghost_email_id: email.emailId } : {}),
              ...(sendOptions.batchId ? { ghost_batch_id: sendOptions.batchId } : {}),
            },
            tags: heloTags([
              HELO_STREAM_TAGS.newsletters,
              email.emailId ? `ghost-email-${email.emailId}` : null,
              heloConfig.tag,
            ]),
            tracking: { opens: sendOptions.openTrackingEnabled, links: false },
          },
          // A test email has no batch, and is never retried, so it gets the SDK's random key
          { idempotencyKey: sendOptions.batchId },
        )
        .catch((err: unknown) => {
          throw explainUnsubscribeRefusal(err, listUnsubscribeUrls);
        });

      return { messageId: null, providerBatchId: accepted.id };
    },

    async sendMessages(batch) {
      const heloConfig = requireConfig();
      if (batch.recipients.length > MAXIMUM_MESSAGES) {
        throw new errors.IncorrectUsageError({
          message: `Helo takes at most ${MAXIMUM_MESSAGES} messages at a time`,
        });
      }
      assertDistinct(batch.recipients);
      const listUnsubscribeUrls = batch.recipients.map(requireListUnsubscribe);
      const from = toMailAddress(batch.from);
      const replyTo = batch.replyTo ? [toMailAddress(batch.replyTo)] : undefined;

      // The last point a failure may throw: no recipient has been reached yet
      await checkChannel(heloConfig);

      const template = toSimpleTemplate(batch, batch.replacementDefinitions);
      const templateData = createTemplateData(batch.replacementDefinitions);
      const tags = heloTags([HELO_STREAM_TAGS.automations, heloConfig.tag]);

      const send = async (recipient: MessageRecipient, index: number): Promise<MessageResult> => {
        try {
          const accepted = await api.sendMessage(
            'broadcast',
            {
              from,
              to: [{ email: recipient.email }],
              replyTo,
              template: { ...template, data: templateData(recipient.replacements) },
              headers: {
                ...AUTO_REPLY_HEADERS,
                'List-Unsubscribe': `<${listUnsubscribeUrls[index]}>`,
              },
              tags,
              tracking: { opens: batch.trackOpens, links: false },
            },
            // The key is the same on every retry, so a retry gets the message id it had before
            { idempotencyKey: idempotencyKey(recipient.key) },
          );
          return { status: 'accepted', messageId: accepted.id };
        } catch (err) {
          // Each recipient reports its own failure, so a retry leaves out those already reached
          return {
            status: 'failed',
            error: explainUnsubscribeRefusal(heloProviderError(err), [listUnsubscribeUrls[index]]),
          };
        }
      };

      const results = await mapWithConcurrency(batch.recipients, MESSAGE_CONCURRENCY, send);
      return new Map(batch.recipients.map(({ key }, index) => [key, results[index]]));
    },

    async sendSingle(email) {
      const heloConfig = requireConfig();
      // No template, so Helo sends the content exactly as written
      const accepted = await api.sendMessage(
        'transactional',
        {
          from: toMailAddress(email.from),
          to: [{ email: email.to }],
          replyTo: email.replyTo ? [toMailAddress(email.replyTo)] : undefined,
          subject: email.subject,
          html: email.html,
          text: email.plaintext,
          headers: AUTO_REPLY_HEADERS,
          tags: heloTags([HELO_STREAM_TAGS.gifts, heloConfig.tag]),
          tracking: { opens: false, links: false },
        },
        {},
      );
      return { messageId: accepted.id };
    },
  };
}

/** The channel's unsubscribe mode, finding the channel when the API key is scoped to it */
function readUnsubscribeMode(api: HeloApi): Promise<string | null> {
  return api
    .request(null, async (helo, config) => {
      const channel = await helo.channels.retrieve(await heloChannelId(helo, config));
      return channel.unsubscribeMode ?? null;
    })
    .catch((err: unknown) => {
      if (err instanceof EmailProviderError && err.statusCode === 403) {
        throw new EmailProviderError({
          provider: 'helo',
          failure: 'permanent',
          message: "Ghost can't read the Helo channel's settings. Give the API key Channels: Read",
          statusCode: 403,
          providerCode: err.providerCode,
          help: HELO_HELP_URL,
        });
      }
      throw err;
    });
}

function assertGhostUnsubscribes(unsubscribeMode: string | null) {
  if (unsubscribeMode === 'delegated' || unsubscribeMode === 'external') {
    return;
  }
  throw new EmailProviderError({
    provider: 'helo',
    failure: 'permanent',
    message: `The Helo channel's unsubscribe mode is "${unsubscribeMode ?? 'helo'}". Set it to "delegated", so members unsubscribe through Ghost`,
    statusCode: null,
    providerCode: null,
    help: HELO_HELP_URL,
  });
}

/**
 * Helo refuses a marketing message unless its List-Unsubscribe is one https URL. Ghost builds that
 * URL from the site's URL, so a site on http can't send marketing mail through Helo: say so, where
 * Helo's own message names only the header
 */
function explainUnsubscribeRefusal<T>(err: T, urls: ReadonlyArray<string>): T | EmailProviderError {
  if (!(err instanceof EmailProviderError) || err.providerCode !== UNSUBSCRIBE_HEADER_INVALID) {
    return err;
  }
  const insecure = urls.find((url) => !url.startsWith('https://'));
  if (!insecure) {
    return err;
  }
  return new EmailProviderError({
    provider: 'helo',
    failure: 'permanent',
    message: `Helo only sends marketing email whose unsubscribe link uses https, and this site's URL is ${new URL(insecure).origin}. Set Ghost's url to an https address`,
    statusCode: err.statusCode ?? null,
    providerCode: err.providerCode,
    context: err.context ?? undefined,
    help: HELO_HELP_URL,
    errorDetails: err.errorDetails ?? undefined,
    err,
  });
}

/** Helo refuses a marketing message without exactly one https List-Unsubscribe URL */
function requireListUnsubscribe({
  replacements,
}: {
  replacements: ReadonlyArray<{ id: string; value: string }>;
}): string {
  const url = replacements.find(({ id }) => id === LIST_UNSUBSCRIBE_REPLACEMENT_ID)?.value;
  if (!url) {
    throw new errors.IncorrectUsageError({
      message: 'Helo needs a List-Unsubscribe URL for every marketing recipient',
    });
  }
  return url;
}

/** Results are keyed by recipient key, and Helo would send to a repeated address twice */
function assertDistinct(recipients: ReadonlyArray<MessageRecipient>) {
  const keys = new Set<string>();
  const addresses = new Set<string>();
  for (const { key, email } of recipients) {
    const address = email.toLowerCase();
    if (keys.has(key) || addresses.has(address)) {
      throw new errors.IncorrectUsageError({
        message: 'A message batch cannot include a key or an address twice',
      });
    }
    keys.add(key);
    addresses.add(address);
  }
}

/** The caller's key when Helo takes it, otherwise a hash of it, which is as stable */
function idempotencyKey(key: string): string {
  return key.length <= MAXIMUM_IDEMPOTENCY_KEY_LENGTH
    ? key
    : crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

/** Runs `fn` over the items, at most `concurrency` at a time, and keeps the results in order */
async function mapWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function toMailAddress(text: string): MailAddress {
  const mailbox = parseMailbox(text);
  if (!mailbox) {
    throw new errors.IncorrectUsageError({ message: `"${text}" is not one email address` });
  }
  return mailbox.name ? { email: mailbox.address, name: mailbox.name } : { email: mailbox.address };
}
