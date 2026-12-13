import Helo, { ApiError } from '@helo-email/sdk';
import type { SendBroadcastRequest, SendMessageRequest } from '@helo-email/sdk';
import type { Logger } from '#foundation/logging';
import type { Metrics } from '#foundation/metrics';
import { EmailProviderError, type EmailProviderFailure } from '../errors';
import type { EmailStream } from '../provider';

/** The SDK's types the other Helo files use, so this file stays the only one importing the SDK */
export type {
  ActivityEvent,
  EventType,
  MailAddress,
  PaginatedEventsResponse,
  SendBroadcastRequest,
  SendMessageRequest,
} from '@helo-email/sdk';
export type HeloClient = Helo;

/** Where and how to reach one Helo channel */
export type HeloConfig = {
  readonly apiKey: string;
  /** Null when the API key is scoped to one channel, which then needs no channel id */
  readonly channelId: string | null;
  readonly baseUrl: string;
  /** The site's own tag, added to every message, like `bulkEmail.mailgun.tag` */
  readonly tag: string | null;
};

export type HeloApiOptions = {
  /** Read on every request, so a config or settings change applies to the next one */
  getConfig: () => HeloConfig | null;
  /** Ghost's product token, such as `Ghost/6.10.0`, sent ahead of the SDK's in `User-Agent` */
  userAgent: string;
  logging: Pick<Logger, 'error'>;
  metrics: Pick<Metrics, 'metric'>;
};

/** The provider-neutral metric a request is timed under, as the Mailgun client records them */
export type HeloMetric = 'email-provider-send' | 'email-provider-get-events';

/** What Helo accepted. `delayed` is still accepted: Helo stored the request and sends it later */
export type HeloAccepted = {
  /** The broadcast id for a broadcast, otherwise the message id */
  readonly id: string;
  readonly delayed: boolean;
};

export type HeloSendOptions = {
  /**
   * Helo returns its first answer to a repeated key instead of sending again. Derive it from
   * what is being sent, such as the batch id, so a retry after an unknown outcome is safe. Without
   * one, the SDK makes a random key, which suits a send that is never retried.
   */
  idempotencyKey?: string;
};

export type HeloApi = {
  isConfigured(): boolean;
  /** The current config, or null while Helo isn't configured */
  getConfig(): HeloConfig | null;
  /** `POST /send/broadcast`: one newsletter batch */
  sendBroadcast(request: SendBroadcastRequest, options: HeloSendOptions): Promise<HeloAccepted>;
  /**
   * `POST /send/broadcast/message` or `/send/transactional`: one message. Doesn't log a
   * `recipients_suppressed` refusal, which is routine when the message has one recipient, so the
   * caller reports it.
   */
  sendMessage(
    mailType: 'broadcast' | 'transactional',
    request: SendMessageRequest,
    options: HeloSendOptions,
  ): Promise<HeloAccepted>;
  /**
   * Any other request, such as reading events or removing a suppression. `call` gets a client
   * for the current config and its channel. Times the request under `metric` when given, and
   * logs and rejects with an EmailProviderError. The SDK retries what it can safely repeat: a
   * GET, PUT or DELETE after a network error, 408 or 5xx, and any request after a 429.
   * `logged` leaves out an error the caller expects, such as a 404 it handles.
   */
  request<T>(
    metric: HeloMetric | null,
    call: (helo: HeloClient, config: HeloConfig) => Promise<T>,
    options?: { logged?: (error: EmailProviderError) => boolean },
  ): Promise<T>;
};

export const HELO_BASE_URL = 'https://api.helohq.com';

/** The tag each stream's messages carry, which event queries filter on. The same as Mailgun's */
export const HELO_STREAM_TAGS: Readonly<Record<EmailStream, string>> = {
  newsletters: 'bulk-email',
  automations: 'automation-email',
  gifts: 'gift-delivery',
};

/** Helo takes at most 5 tags, of letters, digits, `_` and `-` */
const MAXIMUM_TAGS = 5;
const MAXIMUM_TAG_LENGTH = 100;
export const HELO_HELP_URL = 'https://docs.ghost.org/newsletters/#bulk-email-configuration';

const MB = 1024 * 1024;
/** Helo refuses a body over 50 MB. Refusing at 45 MB leaves room and fails before a slow upload */
export const MAXIMUM_BODY_BYTES = 45 * MB;
const BASE_TIMEOUT_MS = 60_000;
/**
 * Time for each MB of body, about 1 Mbit/s, so a 10,000-recipient batch from a site on a slow
 * uplink still finishes uploading
 */
const TIMEOUT_MS_PER_MB = 10_000;
/** Connection failures that mean the request never reached Helo */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
/** The SDK's default, for requests other than sends */
const SDK_RETRIES = 2;
/**
 * Sends are not retried in the SDK. BatchSendingService already retries with the same
 * idempotency key, and only its retries stop at the email's cut-off time and when Ghost shuts
 * down. With both, one batch could make 21 attempts.
 */
const SEND = { retry: false };

/** Helo's code for a send refused because every recipient is suppressed */
export const RECIPIENTS_SUPPRESSED = 'recipients_suppressed';

/**
 * Tags as Helo takes them: other characters become `-`, and duplicates and any past the fifth are
 * dropped. Helo writes tags into message headers in plain text, so they must never hold anything
 * private, such as a member id; that goes in metadata.
 */
export function heloTags(candidates: ReadonlyArray<string | null>): string[] {
  const cleaned = candidates
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, MAXIMUM_TAG_LENGTH))
    .filter((tag) => tag.length > 0);
  return [...new Set(cleaned)].slice(0, MAXIMUM_TAGS);
}

/** Reads `bulkEmail.helo` from config. Null without an API key */
export function readHeloConfig(config: { get(key: string): unknown }): HeloConfig | null {
  const apiKey = config.get('bulkEmail:helo:apiKey');
  if (typeof apiKey !== 'string' || apiKey.length === 0) {
    return null;
  }
  return {
    apiKey,
    channelId: nonEmptyString(config.get('bulkEmail:helo:channelId')),
    baseUrl: nonEmptyString(config.get('bulkEmail:helo:baseUrl')) ?? HELO_BASE_URL,
    tag: nonEmptyString(config.get('bulkEmail:helo:tag')),
  };
}

export function heloNotConfiguredError(): EmailProviderError {
  return new EmailProviderError({
    provider: 'helo',
    failure: 'permanent',
    message: 'Helo is not configured',
    statusCode: null,
    providerCode: null,
    help: HELO_HELP_URL,
  });
}

/**
 * The channel Ghost sends through: the configured one, or else the only one the API key can use,
 * as a channel-scoped key lists only its own channel
 */
export async function heloChannelId(helo: HeloClient, config: HeloConfig): Promise<string> {
  if (config.channelId) {
    return config.channelId;
  }
  const { results } = await helo.channels.list({ limit: 2 });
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

/** 60 seconds, plus 10 for each whole MB of body */
export function requestTimeoutMs(bodyBytes: number): number {
  return BASE_TIMEOUT_MS + Math.floor(bodyBytes / MB) * TIMEOUT_MS_PER_MB;
}

export function createHeloApi({ getConfig, userAgent, logging, metrics }: HeloApiOptions): HeloApi {
  const fetchForHelo = heloFetch(userAgent);

  async function request<T>(
    metric: HeloMetric | null,
    call: (helo: HeloClient, config: HeloConfig) => Promise<T>,
    {
      retry = true,
      logged = () => true,
    }: { retry?: boolean; logged?: (error: EmailProviderError) => boolean } = {},
  ): Promise<T> {
    const config = getConfig();
    if (!config) {
      throw heloNotConfiguredError();
    }
    // The SDK's timeout is off, because heloFetch sets one from the body size
    const helo = new Helo(config.apiKey, {
      baseUrl: config.baseUrl,
      maxRetries: retry ? SDK_RETRIES : 0,
      timeout: 0,
      fetch: fetchForHelo,
    });

    const startTime = Date.now();
    try {
      const result = await call(helo, config);
      record(metric, startTime, 200);
      return result;
    } catch (err) {
      const statusCode = err instanceof ApiError ? err.code : null;
      record(metric, startTime, statusCode);
      const providerError = heloProviderError(err);
      if (logged(providerError)) {
        logging.error(providerError);
      }
      throw providerError;
    }
  }

  function record(metric: HeloMetric | null, startTime: number, statusCode: number | null) {
    if (metric) {
      void metrics.metric(metric, {
        value: Date.now() - startTime,
        statusCode: statusCode ?? undefined,
        provider: 'helo',
      });
    }
  }

  async function sendMessage(
    mailType: 'broadcast' | 'transactional',
    body: SendMessageRequest,
    { idempotencyKey }: HeloSendOptions,
  ): Promise<HeloAccepted> {
    const response: unknown = await request(
      'email-provider-send',
      (helo, config) => {
        const options = { channelId: config.channelId ?? undefined, idempotencyKey };
        return mailType === 'broadcast'
          ? helo.sending.sendBroadcastMessage(body, options)
          : helo.sending.sendTransactional(body, options);
      },
      { ...SEND, logged: ({ providerCode }) => providerCode !== RECIPIENTS_SUPPRESSED },
    );
    return readAccepted(response, 'messageId');
  }

  return {
    isConfigured: () => getConfig() !== null,
    getConfig,
    request: (metric, call, options) => request(metric, call, { logged: options?.logged }),
    sendMessage,
    async sendBroadcast(body, { idempotencyKey }) {
      const response: unknown = await request(
        'email-provider-send',
        (helo, config) =>
          helo.sending.sendBroadcast(body, {
            channelId: config.channelId ?? undefined,
            idempotencyKey,
          }),
        SEND,
      );
      return readAccepted(response, 'broadcastId');
    },
  };

  /**
   * Helo accepts a send with a 200, as `accepted` or `delayed`, and refuses one with a 422 whose
   * `code` says why, which `request` has already rejected with. Read at runtime all the same:
   * anything else may still have been sent.
   */
  function readAccepted(
    response: unknown,
    idKey: 'broadcastId' | 'messageId',
  ): { id: string; delayed: boolean } {
    const body = isRecord(response) ? response : {};
    const id = body[idKey];
    if ((body.status === 'accepted' || body.status === 'delayed') && typeof id === 'string') {
      return { id, delayed: body.status === 'delayed' };
    }
    throw new EmailProviderError({
      provider: 'helo',
      failure: 'outcome-unknown',
      message: `Helo answered a send with status ${JSON.stringify(body.status ?? null)} and no ${idKey}`,
      statusCode: 200,
      providerCode: null,
      context: 'Helo Error',
      help: HELO_HELP_URL,
    });
  }
}

/**
 * Wraps fetch for the SDK: refuses a body Helo would refuse, sets a timeout that grows with
 * the body, and puts Ghost's product token ahead of the SDK's in `User-Agent`.
 */
function heloFetch(userAgent: string): typeof fetch {
  return (input, init) => {
    const bodyBytes = typeof init?.body === 'string' ? Buffer.byteLength(init.body) : 0;
    if (bodyBytes > MAXIMUM_BODY_BYTES) {
      return Promise.reject(new HeloBodyTooLargeError({ bytes: bodyBytes }));
    }
    const headers = new Headers(init?.headers);
    headers.set('User-Agent', `${userAgent} ${headers.get('User-Agent') ?? ''}`.trim());
    // Read at call time, so a test's interceptor sees the request
    return globalThis.fetch(input, {
      ...init,
      headers,
      signal: AbortSignal.timeout(requestTimeoutMs(bodyBytes)),
    });
  };
}

class HeloBodyTooLargeError extends Error {
  constructor({ bytes }: { bytes: number }) {
    super(
      `The request was ${(bytes / MB).toFixed(1)} MB, and Ghost sends at most ${MAXIMUM_BODY_BYTES / MB} MB to Helo`,
    );
    this.name = 'HeloBodyTooLargeError';
  }
}

/**
 * Helo accepted nothing when it answered with an error status. A 409 means an earlier request
 * with the same idempotency key had a different body, which may already have been sent.
 */
export function failureFor(
  status: number | null,
  networkCode: string | null,
): EmailProviderFailure {
  if (status === null) {
    return networkCode !== null && NOT_SENT_CODES.has(networkCode)
      ? 'transient'
      : 'outcome-unknown';
  }
  if (status === 408 || status === 409 || status === 504) {
    return 'outcome-unknown';
  }
  if (status === 429 || status >= 500) {
    return 'transient';
  }
  return 'permanent';
}

/**
 * Normalizes anything a Helo request rejected with. Never holds the request body, which holds
 * member data. `requestId` is what Helo support asks for.
 */
export function heloProviderError(err: unknown): EmailProviderError {
  if (err instanceof EmailProviderError) {
    return err;
  }
  if (!(err instanceof ApiError)) {
    return new EmailProviderError({
      provider: 'helo',
      failure: 'outcome-unknown',
      message: err instanceof Error ? err.message : 'Helo request failed',
      statusCode: null,
      providerCode: null,
      context: 'Helo Error',
      help: HELO_HELP_URL,
      err: err instanceof Error ? err : undefined,
    });
  }

  if (err.code === null) {
    if (err.cause instanceof HeloBodyTooLargeError) {
      return new EmailProviderError({
        provider: 'helo',
        failure: 'permanent',
        message: err.cause.message,
        statusCode: null,
        providerCode: 'request_too_large',
        context: 'Helo Error',
        help: HELO_HELP_URL,
      });
    }
    const networkCode = readNetworkCode(err.cause);
    return new EmailProviderError({
      provider: 'helo',
      failure: failureFor(null, networkCode),
      message:
        networkCode === 'ETIMEDOUT'
          ? 'Helo did not answer in time'
          : `Could not reach Helo: ${networkCode ?? err.message}`,
      statusCode: null,
      providerCode: networkCode,
      context: 'Helo Error without a response',
      help: HELO_HELP_URL,
    });
  }

  const body = err.responseBody ?? {};
  const problemCode = nonEmptyString(body.code);
  const requestId =
    nonEmptyString(body.requestId) ?? nonEmptyString(err.responseHeaders?.['x-request-id']);
  return new EmailProviderError({
    provider: 'helo',
    failure: failureFor(err.code, null),
    message: `Helo ${err.code}: ${err.detail}`.slice(0, 2000),
    statusCode: err.code,
    providerCode: problemCode,
    context: requestId ? `Helo Error ${err.code}, request ${requestId}` : `Helo Error ${err.code}`,
    help: HELO_HELP_URL,
    errorDetails: JSON.stringify({
      provider: 'helo',
      status: err.code,
      errorCode: problemCode,
      requestId,
      errors: body.errors ?? null,
    }),
  });
}

/** The SDK keeps fetch's error as the cause, and fetch keeps the socket's error as its cause */
function readNetworkCode(cause: unknown): string | null {
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) {
    return 'ETIMEDOUT';
  }
  const socketError = cause instanceof Error ? cause.cause : null;
  for (const candidate of [socketError, cause]) {
    if (isRecord(candidate) && typeof candidate.code === 'string') {
      return candidate.code;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
