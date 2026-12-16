import crypto from 'node:crypto';
import nock from 'nock';
import type { EmailProviderFailure } from '../../../../../../core/server/lib/email-providers/errors';
import {
  HELO_STREAM_TAGS,
  createHeloApi,
  type HeloConfig,
} from '../../../../../../core/server/lib/email-providers/helo/helo-api';
import {
  createHeloSender,
  type HeloSender,
} from '../../../../../../core/server/lib/email-providers/helo/helo-sender';
import type {
  EmailProvider,
  EmailStream,
} from '../../../../../../core/server/lib/email-providers/provider';
import { recipientVerificationError } from '../../../../../../core/server/services/email-service/recipient-accounting';
import type { Delivery, ProviderHarness } from '../../../../../utils/email-provider-contract';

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
type Reply = nock.ReplyFnResult;

export type SendRequest = {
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

export type HeloHarness = ProviderHarness & {
  readonly sender: HeloSender;
  /** The channel's unsubscribe mode, `delegated` unless set */
  setUnsubscribeMode(mode: string | null): void;
  /** Makes reading the channel fail with this status */
  failChannelRead(status: number): void;
  /** How many times the provider read the channel */
  channelReads(): number;
  /** Every send request, as Helo received it */
  sendRequests(): ReadonlyArray<SendRequest>;
};

/**
 * Stands in for Helo's API with nock, so the sender makes real requests through Helo's SDK. It
 * behaves as Helo does where Ghost depends on it: `simple` templating replaces a `{{ key }}`
 * placeholder only when the message's data has the key, once and without escaping; a delegated
 * channel refuses a message without one https List-Unsubscribe URL; and an idempotency key
 * replays its first answer for the same body and answers 409 for another.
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
  const api = createHeloApi({
    getConfig: () => (configured ? heloConfig : null),
    userAgent: 'Ghost/test',
    logging: { error: () => {} },
    metrics: { metric: async () => null },
  });
  const sender = createHeloSender({
    api,
    config: { get: (key) => (key === 'bulkEmail:batchSize' ? batchSize : undefined) },
    recipientVerificationError,
  });

  const deliveries: Delivery[] = [];
  const requests: SendRequest[] = [];
  const replayed = new Map<string, { body: string; reply: Reply }>();
  let unsubscribeMode: string | null = 'delegated';
  let channelFailure: number | null = null;
  let channelReads = 0;
  let sendFailure: { failure: EmailProviderFailure; after: number } | null = null;

  // A request no interceptor below matches fails instead of reaching Helo
  nock.disableNetConnect();
  const scope = nock(HELO_API).persist();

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

  scope.post('/send/broadcast').reply(function (_uri, requestBody, callback) {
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
    const serialized = JSON.stringify(body);
    const earlier = key ? replayed.get(key) : undefined;
    if (earlier) {
      callback(
        null,
        earlier.body === serialized ? earlier.reply : problem(409, 'idempotency_conflict'),
      );
      return;
    }

    requests.push({ body, headers });
    const reply = acceptBroadcast(body);
    if (key && reply[0] === 200) {
      replayed.set(key, { body: serialized, reply });
    }
    callback(null, reply);
  });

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

  function acceptBroadcast(body: Record<string, unknown>): Reply {
    const template = body.template as Template;
    if (template.mode !== 'simple') {
      return problem(400, 'invalid_json');
    }
    const messages = body.messages as BroadcastMessage[];
    for (const message of messages) {
      const listUnsubscribe = message.headers?.['List-Unsubscribe'] ?? '';
      if (
        message.to.length !== 1 ||
        (unsubscribeMode === 'delegated' && !/^<https:\/\/[^>\s]+>$/.test(listUnsubscribe))
      ) {
        return problem(422, 'validation_failed');
      }
    }
    for (const message of messages) {
      deliveries.push(deliver(body, template, message));
    }
    return [200, { status: 'accepted', broadcastId: crypto.randomUUID() }];
  }

  return {
    sender,
    // Only newsletter batches are built so far, and the Helo tests skip the contract tests that
    // need the rest of a provider
    provider: sender as unknown as EmailProvider,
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
      throw new Error('Helo suppressions are not built yet');
    },
    publishEvents: () => {
      throw new Error('Helo events are not built yet');
    },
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
  template: Template,
  message: BroadcastMessage,
): Delivery {
  const tags = (body.tags ?? []) as string[];
  const stream = (Object.keys(HELO_STREAM_TAGS) as EmailStream[]).find((name) =>
    tags.includes(HELO_STREAM_TAGS[name]),
  );
  if (!stream) {
    throw new Error(`A Helo request without a stream tag: ${JSON.stringify(tags)}`);
  }
  const data = message.data ?? {};
  const replyTo = (body.replyTo ?? []) as MailAddress[];
  const metadata = (body.metadata ?? {}) as Record<string, unknown>;
  const tracking = (body.tracking ?? {}) as { opens?: boolean };
  return {
    stream,
    to: message.to[0].email,
    from: formatAddress(body.from as MailAddress),
    replyTo: replyTo[0] ? formatAddress(replyTo[0]) : null,
    subject: renderSimple(template.subject ?? '', data),
    html: renderSimple(template.html ?? '', data),
    text: renderSimple(template.text ?? '', data),
    listUnsubscribe: /^<([^>]+)>$/.exec(message.headers?.['List-Unsubscribe'] ?? '')?.[1] ?? null,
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
