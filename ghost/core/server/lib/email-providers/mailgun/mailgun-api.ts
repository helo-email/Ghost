import type { EmailStream } from '../provider';
import type { RecipientVerificationErrorFactory } from '../sending';

/** The tag each stream's messages carry, which event queries filter on */
export const MAILGUN_STREAM_TAGS: Readonly<Record<EmailStream, string>> = {
  newsletters: 'bulk-email',
  automations: 'automation-email',
  gifts: 'gift-delivery',
};

export type MailgunConfig = { get(key: string): unknown };

export type RecipientData = Record<string, Record<string, unknown>>;

export type MailgunMessage = {
  subject: string;
  html: string;
  plaintext: string;
  from: string;
  replyTo?: string;
  tags: string[];
  id?: string;
  domainOverride?: string;
  track_opens?: boolean;
  disable_tracking?: boolean;
  deliveryTime?: Date;
  buildRecipientMessageId?: (recipient: { recipientEmail: string; domain: string }) => string;
};

export type MailgunSuppressionType = 'bounces' | 'complaints' | 'unsubscribes';

/** An event as `MailgunClient.normalizeEvent` shapes it */
export type MailgunClientEvent = {
  id: string;
  type: string;
  severity?: 'permanent' | 'temporary';
  recipientEmail: string;
  emailId?: string;
  providerId?: string;
  timestamp: Date;
  error: { code: number; message: string; enhancedCode: string | null } | null;
};

/** The parts of `lib/mailgun/mailgun-client.js` the Mailgun provider uses */
export type MailgunApiClient = {
  isConfigured(): boolean;
  getBatchSize(): number;
  getTargetDeliveryWindow(): number;
  /**
   * Resolves to null when unconfigured. Rejects with `{error, messageData}` when Mailgun refuses
   * the request, and with the error itself when the message is invalid
   */
  send(
    message: MailgunMessage,
    recipientData: RecipientData,
    replacements: [],
  ): Promise<{ id: string | null } | null>;
  /** One message to one address, without recipient variables. Resolves and rejects as `send` */
  sendSingle(message: MailgunMessage, to: string): Promise<{ id: string } | null>;
  /** Resolves to nothing when unconfigured */
  fetchEvents(
    query: Record<string, string | number>,
    batchHandler: (events: MailgunClientEvent[]) => Promise<void>,
    options: { maxEvents: number; signal?: AbortSignal },
  ): Promise<{ safeCursor?: Date; interrupted?: boolean } | undefined>;
  /** Resolves to false when unconfigured or when the request fails */
  removeSuppression(type: MailgunSuppressionType, email: string): Promise<boolean>;
};

/** What the Mailgun provider is built from. Each part takes only the options it uses */
export type MailgunProviderOptions = {
  mailgunClient: MailgunApiClient;
  config: MailgunConfig;
  recipientVerificationError: RecipientVerificationErrorFactory;
};

/** The stream's tag, and the site's own tag from config. Sends write these and event queries read them */
export function mailgunTags(config: MailgunConfig, stream: EmailStream): string[] {
  const tags = [MAILGUN_STREAM_TAGS[stream]];
  const tagFromConfig = config.get('bulkEmail:mailgun:tag');
  if (typeof tagFromConfig === 'string' && tagFromConfig.length > 0) {
    tags.push(tagFromConfig);
  }
  return tags;
}
