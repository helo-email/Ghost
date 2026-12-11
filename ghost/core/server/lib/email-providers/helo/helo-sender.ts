import crypto from 'node:crypto';
import errors from '@tryghost/errors';
import { parseMailbox } from '@tryghost/parse-email-address/mailbox';
import { EmailProviderError } from '../errors';
import {
  LIST_UNSUBSCRIBE_REPLACEMENT_ID,
  type BatchRecipient,
  type EmailSender,
  type RecipientVerificationErrorFactory,
} from '../sending';
import {
  HELO_HELP_URL,
  HELO_STREAM_TAGS,
  heloNotConfiguredError,
  heloTags,
  type HeloApi,
  type HeloConfig,
  type MailAddress,
} from './helo-api';
import { createTemplateData, toSimpleTemplate } from './helo-template';

/**
 * Helo has no recipient limit, only a 50 MB body, which holds 50,000 or more of Ghost's
 * recipients. 10,000 stays well below that, and makes a large send 10 times fewer requests than
 * Mailgun's 1,000.
 */
const DEFAULT_MAXIMUM_RECIPIENTS = 10_000;

/**
 * How long a channel's unsubscribe mode, once confirmed, is trusted. A newsletter's batches share
 * one check, and a channel moved back to Helo's own unsubscribes stops Ghost's sends within this.
 */
const CHANNEL_CHECK_MS = 5 * 60 * 1000;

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

/** Sends newsletter batches. Automation and gift sends are still to come */
export type HeloSender = Omit<EmailSender, 'getMaximumMessages' | 'sendMessages' | 'sendSingle'>;

/**
 * Sends Ghost's newsletters through Helo, one broadcast per batch, with Ghost's replacement tokens
 * as placeholders in Helo's `simple` template mode. Only sends to a channel whose unsubscribe mode
 * passes Ghost's own List-Unsubscribe URL to recipients.
 */
export function createHeloSender({
  api,
  config,
  recipientVerificationError,
}: HeloSenderOptions): HeloSender {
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
      removableSuppressions: new Set(),
      eventConsistencyWindowMs: 30 * 60 * 1000,
    },

    isConfigured: () => api.isConfigured(),
    getMaximumRecipients,
    // Helo paces a broadcast itself
    getTargetDeliveryWindow: () => 0,

    async sendBatch(email, sendOptions) {
      const heloConfig = api.getConfig();
      if (!heloConfig) {
        throw heloNotConfiguredError();
      }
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
      const accepted = await api.sendBroadcast(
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
        // A test email has no batch, and is never retried
        { idempotencyKey: sendOptions.batchId ?? crypto.randomUUID() },
      );

      return { messageId: null, providerBatchId: accepted.id };
    },
  };
}

/** The channel's unsubscribe mode, finding the channel when the API key is scoped to it */
function readUnsubscribeMode(api: HeloApi): Promise<string | null> {
  return api
    .request(null, async (helo, { channelId }) => {
      const id = channelId ?? (await onlyChannelId(helo.channels.list({ limit: 2 })));
      const channel = await helo.channels.retrieve(id);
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

/** A channel-scoped API key lists only its own channel */
async function onlyChannelId(listing: Promise<{ results: { id?: string }[] }>): Promise<string> {
  const { results } = await listing;
  const id = results.length === 1 ? results[0].id : undefined;
  if (!id) {
    throw new EmailProviderError({
      provider: 'helo',
      failure: 'permanent',
      message:
        'The Helo API key can use more than one channel. Set bulkEmail.helo.channelId to the one Ghost sends through',
      statusCode: null,
      providerCode: null,
      help: HELO_HELP_URL,
    });
  }
  return id;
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

/** Helo refuses a marketing message without exactly one https List-Unsubscribe URL */
function requireListUnsubscribe({ replacements }: BatchRecipient): string {
  const url = replacements.find(({ id }) => id === LIST_UNSUBSCRIBE_REPLACEMENT_ID)?.value;
  if (!url) {
    throw new errors.IncorrectUsageError({
      message: 'Helo needs a List-Unsubscribe URL for every newsletter recipient',
    });
  }
  return url;
}

function toMailAddress(text: string): MailAddress {
  const mailbox = parseMailbox(text);
  if (!mailbox) {
    throw new errors.IncorrectUsageError({ message: `"${text}" is not one email address` });
  }
  return mailbox.name ? { email: mailbox.address, name: mailbox.name } : { email: mailbox.address };
}
