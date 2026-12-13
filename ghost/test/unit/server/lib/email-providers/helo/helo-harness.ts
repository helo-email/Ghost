import crypto from 'node:crypto';
import nock from 'nock';
import type { EmailProviderFailure } from '../../../../../../core/server/lib/email-providers/errors';
import {
  HELO_STREAM_TAGS,
  createHeloApi,
  type ActivityEvent,
  type HeloConfig,
} from '../../../../../../core/server/lib/email-providers/helo/helo-api';
import { createHeloEventSource } from '../../../../../../core/server/lib/email-providers/helo/helo-event-source';
import { createHeloSender } from '../../../../../../core/server/lib/email-providers/helo/helo-sender';
import { createHeloSuppressionGateway } from '../../../../../../core/server/lib/email-providers/helo/helo-suppression-gateway';
import type {
  EmailProvider,
  EmailStream,
} from '../../../../../../core/server/lib/email-providers/provider';
import { recipientVerificationError } from '../../../../../../core/server/services/email-service/recipient-accounting';
import type {
  Delivery,
  ProviderHarness,
  PublishedEvent,
} from '../../../../../utils/email-provider-contract';

export const HELO_API = 'https://api.helo.test';
export const HELO_CHANNEL_ID = '0b6c1d52-0000-4000-8000-000000000001';

type MailAddress = { email: string; name?: string };
type Template = {
  subject?: string;
  html?: string;
  text?: string;
  mode?: string;
  inlineStyles?: boolean;
};
type BroadcastMessage = {
  to: MailAddress[];
  data?: Record<string, unknown>;
  headers?: Record<string, string>;
};
type SingleMessage = {
  to: MailAddress[];
  subject?: string;
  html?: string;
  text?: string;
  template?: Template & { data?: Record<string, unknown> };
  headers?: Record<string, string>;
};
type Reply = nock.ReplyFnResult;
type MailType = 'broadcast' | 'transactional';
export type HeloSuppressionReason = 'bounce' | 'complaint' | 'unsubscribe' | 'manual';

/** An event as Helo's activity API returns it */
export type HeloActivityEvent = ActivityEvent;

export type SendRequest = {
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string | undefined>;
};

export type HeloHarnessOptions = {
  configured: boolean;
  /** Whether Ghost's config names the channel. True unless set */
  channelInConfig?: boolean;
  /** An API key for the whole account, which lists every channel. Scoped to one unless set */
  accountKey?: boolean;
  /** `bulkEmail.batchSize`, unset by default */
  batchSize?: number;
  /** `bulkEmail.helo.tag`, unset by default */
  tag?: string;
};

/** A request to Helo's suppressions API */
export type SuppressionRequest = {
  readonly method: 'GET' | 'POST';
  readonly mailType: string | null;
  readonly email: string | null;
};

export type HeloHarness = ProviderHarness & {
  /**
   * Makes Helo suppress the address for this reason, a bounce unless set. An unsubscribe holds only
   * broadcasts, anything else both mail types
   */
  suppress(email: string, reason?: HeloSuppressionReason): void;
  /** The reason Helo holds the address for, under this mail type, if any */
  suppression(email: string, mailType: MailType): HeloSuppressionReason | null;
  /** Every request to the suppressions API, in order */
  suppressionRequests(): ReadonlyArray<SuppressionRequest>;
  /** Every error the Helo API client logged */
  loggedErrors(): ReadonlyArray<unknown>;
  /** The channel's unsubscribe mode, `delegated` unless set */
  setUnsubscribeMode(mode: string | null): void;
  /** Makes reading the channel fail with this status */
  failChannelRead(status: number): void;
  /** How many times the provider read the channel */
  channelReads(): number;
  /** Every send request, as Helo received it */
  sendRequests(): ReadonlyArray<SendRequest>;
  /** Makes these events, as Helo writes them, available from the activity API */
  publishHeloEvents(events: ReadonlyArray<HeloActivityEvent>): void;
  /** The query of every request for events */
  eventRequests(): ReadonlyArray<URLSearchParams>;
};

/**
 * Stands in for Helo's API with nock, so the sender makes real requests through Helo's SDK. It
 * behaves as Helo does where Ghost depends on it: `simple` templating replaces a `{{ key }}`
 * placeholder only when the message's data has the key, once and without escaping; a delegated
 * channel refuses a message without one https List-Unsubscribe URL; an idempotency key
 * replays its first answer for the same body and answers 409 for another; and the activity API
 * pages events newest first, as helo-activity does.
 */
export function createHeloHarness({
  configured,
  channelInConfig = true,
  accountKey = false,
  batchSize,
  tag,
}: HeloHarnessOptions): HeloHarness {
  const heloConfig: HeloConfig = {
    apiKey: 'helo-test-key',
    channelId: channelInConfig ? HELO_CHANNEL_ID : null,
    baseUrl: HELO_API,
    tag: tag ?? null,
  };
  const loggedErrors: unknown[] = [];
  const api = createHeloApi({
    getConfig: () => (configured ? heloConfig : null),
    userAgent: 'Ghost/test',
    logging: { error: (err: unknown) => loggedErrors.push(err) },
    metrics: { metric: async () => null },
  });
  const sender = createHeloSender({
    api,
    config: { get: (key) => (key === 'bulkEmail:batchSize' ? batchSize : undefined) },
    recipientVerificationError,
  });
  const events = createHeloEventSource({ api });
  const suppressionGateway = createHeloSuppressionGateway({ api });

  const deliveries: Delivery[] = [];
  const requests: SendRequest[] = [];
  const replayed = new Map<string, { body: string; reply: Reply }>();
  let unsubscribeMode: string | null = 'delegated';
  let channelFailure: number | null = null;
  let channelReads = 0;
  let sendFailure: { failure: EmailProviderFailure; after: number } | null = null;
  /** Helo holds one suppression per mail type and address */
  const suppressions = new Map<string, HeloSuppressionReason>();
  const suppressionKey = (mailType: MailType, email: string) => `${mailType} ${email}`;
  const isSuppressed = (mailType: MailType, email: string) =>
    suppressions.has(suppressionKey(mailType, email));
  const suppressionRequests: SuppressionRequest[] = [];
  let failSuppressionRequest = false;
  const published: HeloActivityEvent[] = [];
  const eventRequests: URLSearchParams[] = [];

  // A request no interceptor below matches fails instead of reaching Helo
  nock.disableNetConnect();
  const scope = nock(HELO_API).persist();

  scope
    .get('/activity/events')
    .query(true)
    .reply((uri) => {
      const query = new URL(uri, HELO_API).searchParams;
      eventRequests.push(query);
      return listEvents(published, query);
    });

  scope
    .get('/channels')
    .query(true)
    .reply(() => [
      200,
      {
        totalCount: accountKey ? 2 : 1,
        results: accountKey
          ? [{ id: HELO_CHANNEL_ID }, { id: crypto.randomUUID() }]
          : [{ id: HELO_CHANNEL_ID }],
      },
    ]);

  scope.get(`/channels/${HELO_CHANNEL_ID}`).reply(() => {
    channelReads += 1;
    if (channelFailure !== null) {
      return [channelFailure, { status: channelFailure, code: 'forbidden', detail: 'Forbidden' }];
    }
    return [200, { id: HELO_CHANNEL_ID, ...(unsubscribeMode ? { unsubscribeMode } : {}) }];
  });

  /** A send endpoint: fails on demand, and replays an idempotency key's first answer */
  const sendEndpoint = (path: string, accept: (body: Record<string, unknown>) => Reply) => {
    scope.post(path).reply(function (_uri, requestBody, callback) {
      const body = requestBody as Record<string, unknown>;
      const headers = Object.fromEntries(
        Object.entries(this.req.headers).map(([name, value]) => [
          name,
          Array.isArray(value) ? value[0] : value,
        ]),
      );

      const failure = takeSendFailure();
      if (failure === 'outcome-unknown') {
        // The error drops the connection, and nock ignores the result beside it
        callback(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), [500]);
        return;
      }
      if (failure) {
        callback(null, problem(failure === 'transient' ? 503 : 422));
        return;
      }

      const key = headers['x-helo-idempotency-key'];
      const replayKey = key ? `${path} ${key}` : null;
      const serialized = JSON.stringify(body);
      const earlier = replayKey ? replayed.get(replayKey) : undefined;
      if (earlier) {
        callback(
          null,
          earlier.body === serialized ? earlier.reply : problem(409, 'idempotency_conflict'),
        );
        return;
      }

      requests.push({ path, body, headers });
      const reply = accept(body);
      if (replayKey && reply[0] === 200) {
        replayed.set(replayKey, { body: serialized, reply });
      }
      callback(null, reply);
    });
  };

  sendEndpoint('/send/broadcast', (body) => {
    const template = body.template as Template;
    if (template.mode !== 'simple') {
      return problem(400, 'invalid_json');
    }
    const messages = body.messages as BroadcastMessage[];
    for (const message of messages) {
      const error = checkMarketingMessage(message.to, message.headers ?? {});
      if (error) {
        return error;
      }
    }
    // A broadcast drops suppressed recipients and sends to the rest
    for (const message of messages.filter(({ to }) => !isSuppressed('broadcast', to[0].email))) {
      const { subject = '', html = '', text = '' } = template;
      deliveries.push(
        deliver(body, message.to[0], message.headers ?? {}, {
          subject: renderSimple(subject, message.data ?? {}),
          html: renderSimple(html, message.data ?? {}),
          text: renderSimple(text, message.data ?? {}),
        }),
      );
    }
    return [200, { status: 'accepted', broadcastId: crypto.randomUUID() }];
  });

  sendEndpoint('/send/broadcast/message', (body) => {
    const message = body as SingleMessage;
    const template = message.template ?? {};
    if (template.mode !== 'simple') {
      return problem(400, 'invalid_json');
    }
    const error =
      checkMarketingMessage(message.to, message.headers ?? {}) ??
      checkSuppressed('broadcast', message.to);
    if (error) {
      return error;
    }
    const data = template.data ?? {};
    const delivery = deliver(body, message.to[0], message.headers ?? {}, {
      subject: renderSimple(template.subject ?? '', data),
      html: renderSimple(template.html ?? '', data),
      text: renderSimple(template.text ?? '', data),
    });
    deliveries.push(delivery);
    return [200, { status: 'accepted', messageId: delivery.messageId }];
  });

  sendEndpoint('/send/transactional', (body) => {
    const message = body as SingleMessage;
    const error = checkSuppressed('transactional', message.to);
    if (error) {
      return error;
    }
    // Without a template, Helo sends the content as written
    const delivery = deliver(body, message.to[0], message.headers ?? {}, {
      subject: message.subject ?? '',
      html: message.html ?? '',
      text: message.text ?? '',
    });
    deliveries.push(delivery);
    return [200, { status: 'accepted', messageId: delivery.messageId }];
  });

  /** What Helo requires of each marketing message */
  function checkMarketingMessage(to: MailAddress[], headers: Record<string, string>): Reply | null {
    const listUnsubscribe = headers['List-Unsubscribe'] ?? '';
    if (
      to.length !== 1 ||
      (unsubscribeMode === 'delegated' && !/^<https:\/\/[^>\s]+>$/.test(listUnsubscribe))
    ) {
      return problem(422, 'validation_failed');
    }
    return null;
  }

  /**
   * `GET /suppressions` and `POST /suppressions/remove`, as helo-suppressions answers them. Removal
   * takes whatever suppression the mail type holds for the address, except a complaint or an
   * unsubscribe, and answers `success: false` with a message for those and for an address it
   * doesn't hold.
   */
  scope
    .get('/suppressions')
    .query(true)
    .reply((uri) => {
      const query = new URL(uri, HELO_API).searchParams;
      const mailType = query.get('mailType') as MailType | null;
      const email = query.get('email');
      suppressionRequests.push({ method: 'GET', mailType, email });
      if (failSuppressionRequest) {
        failSuppressionRequest = false;
        return problem(503);
      }
      if (query.get('channelId') !== HELO_CHANNEL_ID || !mailType) {
        return problem(400, 'validation_failed');
      }
      const results = [...suppressions]
        .map(([key, reason]) => ({ key: key.split(' '), reason }))
        .filter(({ key }) => key[0] === mailType && (!email || key[1] === email))
        .map(({ key, reason }) => ({ email: key[1], reason, createdAt: new Date().toISOString() }));
      return [200, { totalCount: results.length, results }];
    });

  scope.post('/suppressions/remove').reply((_uri, requestBody) => {
    const { channelId, mailType, emails } = requestBody as {
      channelId?: string;
      mailType: MailType;
      emails: string[];
    };
    suppressionRequests.push({ method: 'POST', mailType, email: emails[0] ?? null });
    if (failSuppressionRequest) {
      failSuppressionRequest = false;
      return problem(503);
    }
    if (channelId !== HELO_CHANNEL_ID) {
      return problem(400, 'validation_failed');
    }
    const results = emails.map((email) => {
      const reason = suppressions.get(suppressionKey(mailType, email));
      if (!reason) {
        return { email, success: false, message: 'Recipient is not suppressed' };
      }
      if (reason === 'complaint' || reason === 'unsubscribe') {
        return {
          email,
          success: false,
          message: `Suppressions due to ${reason === 'complaint' ? 'spam complaints' : 'unsubscribes'} cannot be removed`,
        };
      }
      suppressions.delete(suppressionKey(mailType, email));
      return { email, success: true };
    });
    return [200, { results }];
  });

  /** Helo refuses a message whose recipients are all suppressed */
  function checkSuppressed(mailType: MailType, to: MailAddress[]): Reply | null {
    return to.every(({ email }) => isSuppressed(mailType, email))
      ? problem(422, 'recipients_suppressed')
      : null;
  }

  function takeSendFailure(): EmailProviderFailure | null {
    if (!sendFailure) {
      return null;
    }
    if (sendFailure.after > 0) {
      sendFailure.after -= 1;
      return null;
    }
    const { failure } = sendFailure;
    sendFailure = null;
    return failure;
  }

  return {
    provider: { ...sender, events, suppressions: suppressionGateway } satisfies EmailProvider,
    suppress: (email, reason = 'bounce') => {
      const mailTypes: MailType[] =
        reason === 'unsubscribe' ? ['broadcast'] : ['broadcast', 'transactional'];
      for (const mailType of mailTypes) {
        suppressions.set(suppressionKey(mailType, email), reason);
      }
    },
    suppression: (email, mailType) => suppressions.get(suppressionKey(mailType, email)) ?? null,
    suppressionRequests: () => suppressionRequests,
    loggedErrors: () => loggedErrors,
    deliveries: () => deliveries,
    sendRequests: () => requests,
    setUnsubscribeMode: (mode) => {
      unsubscribeMode = mode;
    },
    failChannelRead: (status) => {
      channelFailure = status;
    },
    channelReads: () => channelReads,
    failSendRequest: (failure, { after }) => {
      sendFailure = { failure, after };
    },
    failNextSuppressionRequest: () => {
      failSuppressionRequest = true;
    },
    publishEvents: (providerEvents) => {
      published.push(...providerEvents.map(toHeloEvent));
    },
    publishHeloEvents: (heloEvents) => {
      published.push(...heloEvents);
    },
    eventRequests: () => eventRequests,
    close: async () => {
      nock.cleanAll();
      nock.enableNetConnect();
    },
  };
}

/** A problem+json error, as Helo sends one */
function problem(status: number, code = status === 422 ? 'domain_unverified' : 'error'): Reply {
  return [
    status,
    { status, code, detail: `Helo answered ${status}`, requestId: 'request-1' },
    { 'Content-Type': 'application/problem+json' },
  ];
}

/** `simple` mode: one pass, keys missing from the data and everything else left as written */
function renderSimple(text: string, data: Record<string, unknown>): string {
  return text.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (whole, key: string) =>
    key in data ? String(data[key] ?? '') : whole,
  );
}

function deliver(
  body: Record<string, unknown>,
  to: MailAddress,
  headers: Record<string, string>,
  content: { subject: string; html: string; text: string },
): Delivery {
  const tags = (body.tags ?? []) as string[];
  const stream = (Object.keys(HELO_STREAM_TAGS) as EmailStream[]).find((name) =>
    tags.includes(HELO_STREAM_TAGS[name]),
  );
  if (!stream) {
    throw new Error(`A Helo request without a stream tag: ${JSON.stringify(tags)}`);
  }
  const replyTo = (body.replyTo ?? []) as MailAddress[];
  const metadata = (body.metadata ?? {}) as Record<string, unknown>;
  const tracking = (body.tracking ?? {}) as { opens?: boolean };
  return {
    stream,
    to: to.email,
    from: formatAddress(body.from as MailAddress),
    replyTo: replyTo[0] ? formatAddress(replyTo[0]) : null,
    ...content,
    listUnsubscribe: /^<([^>]+)>$/.exec(headers['List-Unsubscribe'] ?? '')?.[1] ?? null,
    trackOpens: tracking.opens === true,
    deliveryTime: null,
    emailId: typeof metadata.ghost_email_id === 'string' ? metadata.ghost_email_id : null,
    // Helo gives every message its own Message-Id
    messageId: crypto.randomUUID(),
  };
}

function formatAddress({ email, name }: MailAddress): string {
  return name ? `${name} <${email}>` : email;
}

/**
 * `GET /activity/events` as helo-activity answers it: the channel's events carrying every tag
 * given, sorted newest first on timestamp then event id, with a cursor after the last event of a
 * page whenever the page holds fewer than all matching events. The old `after` is refused.
 */
function listEvents(published: ReadonlyArray<HeloActivityEvent>, query: URLSearchParams): Reply {
  if (query.has('after')) {
    return problem(400, 'validation_failed');
  }
  const list = (name: string) => query.get(name)?.split(',') ?? null;
  const tags = list('tags');
  const eventTypes = list('eventTypes');
  const startDate = query.get('startDate');
  const endDate = query.get('endDate');
  const limit = Number(query.get('limit') ?? 50);

  const matching = published
    .filter(
      (event) =>
        (!query.get('channelId') || event.channelId === query.get('channelId')) &&
        (!tags || tags.every((tag) => event.tags?.includes(tag))) &&
        (!eventTypes || eventTypes.includes(event.eventType)) &&
        (!startDate || Date.parse(event.timestamp) >= Date.parse(startDate)) &&
        (!endDate || Date.parse(event.timestamp) <= Date.parse(endDate)),
    )
    .toSorted(newestFirst);

  const cursor = query.get('cursor');
  const after: [number, string] | null = cursor
    ? JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    : null;
  const remaining = after
    ? matching.filter((event) => newestFirst(event, sortKey(after)) > 0)
    : matching;
  const results = remaining.slice(0, limit);
  const last = results.at(-1);

  return [
    200,
    {
      totalCount: matching.length,
      ...(last && results.length < matching.length
        ? {
            cursor: Buffer.from(
              JSON.stringify([Date.parse(last.timestamp), last.eventId]),
            ).toString('base64url'),
            after: Date.parse(last.timestamp),
          }
        : {}),
      results,
    },
  ];
}

function sortKey([timestamp, eventId]: [number, string]): Pick<
  HeloActivityEvent,
  'timestamp' | 'eventId'
> {
  return { timestamp: new Date(timestamp).toISOString(), eventId };
}

function newestFirst(
  a: Pick<HeloActivityEvent, 'timestamp' | 'eventId'>,
  b: Pick<HeloActivityEvent, 'timestamp' | 'eventId'>,
): number {
  return Date.parse(b.timestamp) - Date.parse(a.timestamp) || b.eventId.localeCompare(a.eventId);
}

/** A contract test's event as Helo would write it */
function toHeloEvent(event: PublishedEvent): HeloActivityEvent {
  return {
    eventId: event.id,
    messageId: event.providerId ?? crypto.randomUUID(),
    channelId: HELO_CHANNEL_ID,
    mailType: event.stream === 'gifts' ? 'transactional' : 'broadcast',
    eventType: event.type === 'failed' ? 'bounced' : event.type,
    timestamp: event.timestamp.toISOString(),
    subject: 'A subject',
    recipients: [event.recipientEmail],
    tags: [HELO_STREAM_TAGS[event.stream]],
    metadata: event.emailId ? { ghost_email_id: event.emailId } : {},
    details: event.error
      ? {
          type: event.severity === 'permanent' ? 'Hard' : 'Soft',
          subType: event.suppressed ? 'Suppressed' : 'General',
          code: event.error.message,
        }
      : {},
  };
}
