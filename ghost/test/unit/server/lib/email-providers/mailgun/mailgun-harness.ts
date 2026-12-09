import nock from 'nock';
// @ts-expect-error This module lacks type definitions.
import MailgunClient from '../../../../../../core/server/lib/mailgun/mailgun-client';
import type { EmailProviderFailure } from '../../../../../../core/server/lib/email-providers/errors';
import type { EmailStream } from '../../../../../../core/server/lib/email-providers/provider';
import { MAILGUN_STREAM_TAGS } from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-api';
import { createMailgunEmailProvider } from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-email-provider';
import { recipientVerificationError } from '../../../../../../core/server/services/email-service/recipient-accounting';
import type {
  Delivery,
  ProviderHarness,
  PublishedEvent,
} from '../../../../../utils/email-provider-contract';

const API = 'https://api.mailgun.net';
export const MAILGUN_DOMAIN = 'mg.site.example.com';
/** Every message MailgunClient sends carries this tag as well as the stream's */
const CLIENT_TAG = 'ghost-email';

/**
 * Stands in for Mailgun's API with nock, so the real `MailgunClient` and mailgun.js build and send
 * every request. Sends are delivered the way Mailgun substitutes `%recipient.<name>%` variables:
 * once, and literally.
 */
export function createMailgunHarness({ configured }: { configured: boolean }): ProviderHarness {
  const bulkEmail = {
    batchSize: 10,
    ...(configured
      ? { mailgun: { apiKey: 'key-test', domain: MAILGUN_DOMAIN, baseUrl: `${API}/v3` } }
      : {}),
  };
  const config = {
    get: (key: string) => (key === 'bulkEmail' ? bulkEmail : undefined),
  };
  const mailgunClient = new MailgunClient({ config, settings: { get: () => null } });
  const provider = createMailgunEmailProvider({
    mailgunClient,
    config,
    recipientVerificationError,
  });

  const deliveries: Delivery[] = [];
  const published: PublishedEvent[] = [];
  let sendFailure: { failure: EmailProviderFailure; after: number } | null = null;
  let failNextSuppression = false;
  let minted = 0;

  // A request no interceptor below matches fails instead of reaching Mailgun
  nock.disableNetConnect();

  nock(API)
    .persist()
    .post(/^\/v3\/[^/]+\/messages$/)
    .reply(function (uri, body, callback) {
      if (sendFailure && sendFailure.after === 0) {
        const { failure } = sendFailure;
        sendFailure = null;
        if (failure === 'outcome-unknown') {
          // The error drops the connection; nock ignores the result beside it
          callback(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), [500]);
        } else if (failure === 'transient') {
          callback(null, [503, 'Service Unavailable']);
        } else {
          callback(null, [400, { message: "'from' parameter is not a valid address" }]);
        }
        return;
      }
      if (sendFailure) {
        sendFailure.after -= 1;
      }

      const domain = uri.split('/')[2];
      const fields = parseMultipart(String(body), String(this.req.headers['content-type']));
      const messageIdHeader = first(fields, 'h:Message-Id');
      const response = messageIdHeader ?? `<${Date.now()}.${(minted += 1)}@${domain}>`;
      deliveries.push(...deliver(fields, response));
      callback(null, [200, { id: response, message: 'Queued. Thank you.' }]);
    });

  nock(API)
    .persist()
    .get(new RegExp(`^/v3/${MAILGUN_DOMAIN}/events(/[^/?]+)?(\\?.*)?$`))
    .reply(function (uri) {
      const url = new URL(uri, API);
      const offset = Number(/\/events\/([^/]+)$/.exec(url.pathname)?.[1] ?? 0);
      const types = url.searchParams.get('event')?.split(' OR ') ?? [];
      const tags = url.searchParams.get('tags')?.split(' AND ') ?? [];
      const begin = Number(url.searchParams.get('begin') ?? -Infinity);
      const end = Number(url.searchParams.get('end') ?? Infinity);
      const limit = Number(url.searchParams.get('limit') ?? 300);

      const matching = published
        .filter((event) => {
          const seconds = event.timestamp.getTime() / 1000;
          return (
            types.includes(event.type) &&
            tags.every((tag) => tagsFor(event.stream).includes(tag)) &&
            seconds >= begin &&
            seconds <= end
          );
        })
        .toSorted((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

      return [
        200,
        {
          items: matching.slice(offset, offset + limit).map(toMailgunEvent),
          paging: { next: `${API}/v3/${MAILGUN_DOMAIN}/events/${offset + limit}` },
        },
      ];
    });

  nock(API)
    .persist()
    .delete(new RegExp(`^/v3/${MAILGUN_DOMAIN}/(bounces|complaints|unsubscribes)/[^/]+$`))
    .reply(() => {
      if (failNextSuppression) {
        failNextSuppression = false;
        return [500, { message: 'Internal Server Error' }];
      }
      return [200, { message: 'Suppression has been removed' }];
    });

  return {
    provider,
    deliveries: () => deliveries,
    failSendRequest: (failure, { after }) => {
      sendFailure = { failure, after };
    },
    failNextSuppressionRequest: () => {
      failNextSuppression = true;
    },
    publishEvents: (events) => {
      published.push(...events);
    },
    errorDetailsHoldRequest: true,
    close: async () => {
      nock.cleanAll();
      nock.enableNetConnect();
    },
  };
}

/** What each recipient of one accepted request receives */
function deliver(fields: Map<string, string[]>, response: string): Delivery[] {
  const recipientVariables: Record<string, Record<string, unknown>> = JSON.parse(
    first(fields, 'recipient-variables') ?? '{}',
  );
  const tags = fields.get('o:tag') ?? [];
  const stream = (Object.keys(MAILGUN_STREAM_TAGS) as EmailStream[]).find((name) =>
    tags.includes(MAILGUN_STREAM_TAGS[name]),
  );
  if (!stream) {
    throw new Error(`Mailgun request without a stream tag: ${JSON.stringify(tags)}`);
  }
  const deliveryTime = first(fields, 'o:deliverytime');
  const listUnsubscribeHeader = first(fields, 'h:List-Unsubscribe');

  return (fields.get('to') ?? []).map((to) => {
    const variables = recipientVariables[to] ?? {};
    // One pass with a replacer function, so substituted values are never read again
    const substitute = (text: string) =>
      text.replace(/%recipient\.([\w-]+)%/g, (whole, name: string) =>
        name in variables ? String(variables[name]) : whole,
      );
    const listUnsubscribe = listUnsubscribeHeader
      ? (/<([^>]+)>/.exec(substitute(listUnsubscribeHeader))?.[1] ?? null)
      : null;

    return {
      stream,
      to,
      from: first(fields, 'from') ?? '',
      replyTo: first(fields, 'h:Reply-To'),
      subject: substitute(first(fields, 'subject') ?? ''),
      html: substitute(first(fields, 'html') ?? ''),
      text: substitute(first(fields, 'text') ?? ''),
      listUnsubscribe,
      // Without an o:tracking-opens field Mailgun uses the domain's setting, off here
      trackOpens:
        first(fields, 'o:tracking') !== 'no' && first(fields, 'o:tracking-opens') === 'yes',
      deliveryTime: deliveryTime ? new Date(deliveryTime) : null,
      emailId: first(fields, 'v:email-id'),
      messageId: substitute(response).replace(/^<|>$/g, ''),
    };
  });
}

function tagsFor(stream: EmailStream): string[] {
  return [CLIENT_TAG, MAILGUN_STREAM_TAGS[stream]];
}

/** The event as Mailgun's events API returns it */
function toMailgunEvent(event: PublishedEvent) {
  return {
    id: event.id,
    event: event.type,
    ...(event.severity ? { severity: event.severity } : {}),
    recipient: event.recipientEmail,
    timestamp: event.timestamp.getTime() / 1000,
    tags: tagsFor(event.stream),
    'user-variables': event.emailId ? { 'email-id': event.emailId } : {},
    message: { headers: { 'message-id': event.providerId } },
    ...(event.error
      ? {
          'delivery-status': {
            // Mailgun reports a send it dropped for a suppressed address with code 605
            code: event.suppressed ? 605 : event.error.code,
            message: event.error.message,
            ...(event.error.enhancedCode ? { 'enhanced-code': event.error.enhancedCode } : {}),
          },
        }
      : {}),
    ...(event.suppressed ? { reason: 'suppress-bounce' } : {}),
  };
}

function first(fields: Map<string, string[]>, name: string): string | null {
  return fields.get(name)?.[0] ?? null;
}

function parseMultipart(body: string, contentType: string): Map<string, string[]> {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType);
  if (!boundary) {
    throw new Error(`Expected a multipart request, got ${contentType}`);
  }
  const fields = new Map<string, string[]>();
  for (const part of body.split(`--${boundary[1] ?? boundary[2]}`)) {
    const match =
      /^\r\nContent-Disposition: form-data; name="([^"]+)"[^]*?\r\n\r\n([^]*)\r\n$/.exec(part);
    if (match) {
      fields.set(match[1], [...(fields.get(match[1]) ?? []), match[2]]);
    }
  }
  return fields;
}
