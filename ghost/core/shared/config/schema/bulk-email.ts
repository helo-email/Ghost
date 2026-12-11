import { z } from 'zod';
import { httpUrl, knownKeys } from './primitives';

/**
 * Mailgun credentials set in config. They take precedence over the ones saved
 * in Admin settings. The section is optional, since sites that configure
 * Mailgun in Admin have none.
 *
 * Closed: MailgunClient reads only the keys named here, and the email services
 * read `tag`. An unknown key is reported, then stripped.
 */
const mailgun = knownKeys('bulkEmail:mailgun', {
  apiKey: z.string().optional().meta({
    description: 'Mailgun API key. Use `bulkEmail__mailgun__apiKey_FILE` to read it from a file.',
  }),
  domain: z
    .string()
    .optional()
    .meta({
      description: 'Mailgun sending domain.',
      examples: ['mg.example.com'],
    }),
  baseUrl: httpUrl()
    .optional()
    .meta({
      description: "Mailgun API base URL, which depends on the account's region.",
      examples: ['https://api.mailgun.net/v3', 'https://api.eu.mailgun.net/v3'],
    }),
  tag: z
    .string()
    .optional()
    .meta({
      description:
        "Extra tag added to every message, so one account's events can be split by site.",
      examples: ['site-1234'],
    }),
  testmode: z.boolean().optional().meta({
    description: 'Sends with Mailgun test mode, so Mailgun accepts messages but delivers none.',
    hidden: true,
  }),
})
  .optional()
  .meta({
    description: 'Mailgun credentials. Overrides those saved in Admin.',
  });

/**
 * Helo credentials. Helo is a private feature: a site sends through Helo only
 * when `provider` is `"helo"` and the `heloEmailProvider` labs flag is on.
 *
 * Closed, as for Mailgun.
 */
const helo = knownKeys('bulkEmail:helo', {
  apiKey: z.string().optional().meta({
    description:
      'Helo API key, scoped to one channel. Use `bulkEmail__helo__apiKey_FILE` to read it from a file.',
  }),
  channelId: z.string().optional().meta({
    description: 'Helo channel to send from. Needed only when the API key is not channel-scoped.',
  }),
  baseUrl: httpUrl()
    .optional()
    .meta({
      description: 'Helo API base URL.',
      examples: ['https://api.helohq.com'],
    }),
  tag: z
    .string()
    .optional()
    .meta({
      description:
        "Extra tag added to every message, so one channel's events can be split by site.",
      examples: ['site-1234'],
    }),
})
  .optional()
  .meta({
    description: 'Helo credentials. A private feature, behind the heloEmailProvider labs flag.',
    hidden: true,
  });

/**
 * Bulk email: newsletters, and the provider that sends them. defaults.json
 * supplies the batching keys, but every reader allows for a missing section,
 * so it is optional.
 *
 * Closed: every `bulkEmail:<key>` read names a key here. The public config
 * endpoint and MailgunClient read the whole section, but only these keys.
 */
export const bulkEmail = knownKeys('bulkEmail', {
  provider: z
    .enum(['mailgun', 'helo'])
    .optional()
    .meta({
      description:
        'Which provider sends email. Mailgun when unset. "helo" also needs the heloEmailProvider labs flag.',
      examples: ['mailgun'],
    }),
  /**
   * MailgunClient refuses anything but a positive integer when it is built, so
   * this is no stricter than Ghost already was.
   */
  batchSize: z
    .int()
    .min(1)
    .meta({
      description: 'Most recipients in one batch sent to the provider.',
      examples: [1000],
    }),
  /** The batch sending service refuses anything but a positive integer. */
  batchCreationConcurrency: z
    .int()
    .min(1)
    .meta({
      description: 'Batches created at once while preparing a newsletter.',
      examples: [2],
    }),
  resumeMaxAgeMs: z.number().meta({
    description:
      'How old, in milliseconds, an interrupted send can be and still resume after a restart. Older sends are marked failed.',
    examples: [86400000],
  }),
  /**
   * Read with `parseInt`, which takes a numeric string, so a string is allowed.
   */
  targetDeliveryWindow: z
    .union([z.number(), z.string()])
    .optional()
    .meta({
      description:
        'Milliseconds over which to spread delivery of one newsletter, using Mailgun scheduled delivery. 0 or unset sends at once.',
      examples: [300000],
    }),
  mailgun,
  helo,
})
  .optional()
  .meta({ description: 'Newsletter sending: batching and the email provider.' });
