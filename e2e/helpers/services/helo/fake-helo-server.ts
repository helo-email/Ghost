import express from 'express';
import http from 'node:http';
import https from 'node:https';
import { FakeServer } from '@/helpers/services/fake-server';
import { z } from 'zod';

/** The one channel the fake serves. Its API key is scoped to it, so Ghost needs no channel id */
export const FAKE_HELO_CHANNEL_ID = '00000000-0000-4000-8000-000000004e10';
export const FAKE_HELO_API_KEY = 'fake-helo-api-key';

export type HeloMailType = 'broadcast' | 'transactional';
export type HeloSuppressionReason = 'bounce' | 'complaint' | 'unsubscribe' | 'manual';
export type HeloEventType = 'delivered' | 'opened' | 'bounced' | 'complained' | 'unsubscribed';

interface MailAddress {
  email: string;
  name?: string;
}

/** An event as `GET /activity/events` returns it */
export interface HeloEvent {
  eventId: string;
  messageId: string;
  channelId: string;
  mailType: HeloMailType;
  eventType: HeloEventType;
  timestamp: string;
  subject: string;
  recipients: string[];
  tags: string[];
  metadata: Record<string, string>;
  details: Record<string, unknown>;
}

/** One message as its recipient receives it, after Helo's rendering */
export interface SentMessage {
  /** The id Helo gives each message, which its events carry. Its Message-Id header is `<id@fake.helo.test>` */
  id: string;
  mailType: HeloMailType;
  /** The broadcast it was part of, if any */
  broadcastId: string | null;
  from: MailAddress;
  to: string;
  replyTo: MailAddress[];
  subject: string;
  html: string;
  text: string;
  /** The headers as sent, with `List-Unsubscribe` rewritten to the proxy in `delegated` mode */
  headers: Record<string, string>;
  /** Ghost's own `List-Unsubscribe` URL, before any rewriting */
  unsubscribeUrl: string | null;
  tags: string[];
  metadata: Record<string, string>;
  trackOpens: boolean;
  timestamp: Date;
}

/** A one-click unsubscribe the proxy forwarded to Ghost */
export interface ForwardedUnsubscribe {
  url: string;
  status?: number;
  error?: string;
}

interface BroadcastFailure {
  recipients: { to: MailAddress[] };
  messageIndex: number;
  errorCode: string;
  errorMessage: string;
}

interface Broadcast {
  id: string;
  createdAt: string;
  subject: string;
  messages: number;
  failures: BroadcastFailure[];
  suppressions: string[];
}

const rate = z.number().min(0).max(1);
const duration = z.number().int().min(0);

const behaviorSchema = z
  .object({
    minResponseDelayMs: duration,
    maxResponseDelayMs: duration,
    /** Chance that a send request fails with a 503 */
    sendFailureRate: rate,
    /** Chance that a message in a broadcast fails to send, listed under the broadcast's failures */
    messageFailureRate: rate,
    /** Chance that a recipient hard-bounces instead of getting a `delivered` event */
    bouncedRate: rate,
    /** Chance that a delivered recipient opens the email, when open tracking is on */
    openedRate: rate,
    minOpenDelaySeconds: duration,
    maxOpenDelaySeconds: duration,
    /** How the channel handles unsubscribes. Ghost refuses to send unless it's `delegated` or `external` */
    unsubscribeMode: z.enum(['helo', 'delegated', 'external']),
    /** Where readers reach the unsubscribe proxy, e.g. http://127.0.0.1:4011. Taken from each send's Host when empty */
    publicUrl: z.string(),
    /** Connect to this host to forward unsubscribes, keeping the URL's Host header, e.g. host.docker.internal */
    forwardHost: z.string(),
    eventRetentionHours: z.number().positive(),
  })
  .strict();

export type FakeHeloBehavior = z.infer<typeof behaviorSchema>;

// Deterministic by default so browser tests don't flake; the dev lane opts into realism.
export const DEFAULT_BEHAVIOR: Readonly<FakeHeloBehavior> = Object.freeze({
  minResponseDelayMs: 0,
  maxResponseDelayMs: 0,
  sendFailureRate: 0,
  messageFailureRate: 0,
  bouncedRate: 0,
  openedRate: 0,
  minOpenDelaySeconds: 0,
  maxOpenDelaySeconds: 0,
  unsubscribeMode: 'delegated',
  publicUrl: '',
  forwardHost: '',
  eventRetentionHours: 72,
});

const behaviorKeys = Object.keys(DEFAULT_BEHAVIOR) as (keyof FakeHeloBehavior)[];

/** Reads `FAKE_HELO_OPENED_RATE`-style variables for each behavior key */
export function behaviorFromEnv(env: NodeJS.ProcessEnv): Partial<FakeHeloBehavior> {
  const input: Record<string, unknown> = {};

  for (const key of behaviorKeys) {
    const value = env[`FAKE_HELO_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`];
    if (value !== undefined && value !== '') {
      input[key] = typeof DEFAULT_BEHAVIOR[key] === 'number' ? Number(value) : value;
    }
  }

  return behaviorSchema.partial().parse(input);
}

const TEMPLATE_MODES = new Set(['simple', 'none']);
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g;
const MAX_EVENT_PAGE_SIZE = 100;
const MAX_LIST_PAGE_SIZE = 500;
const MAX_RECORDED_UNSUBSCRIBES = 1000;
/** Mailpit refuses these in its generic Headers map */
const RESERVED_HEADERS = new Set(['reply-to', 'sender', 'from', 'to', 'subject', 'date']);

/** A request Helo refuses, with the problem+json body it answers with */
class HeloProblem extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, detail: string) {
    super(detail);
    this.status = status;
    this.code = code;
  }
}

interface StoredEvent {
  seq: number;
  event: HeloEvent;
}

interface MessageInput {
  to: MailAddress[];
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
  data: Record<string, unknown> | null;
}

interface MailPitAddress {
  Name: string;
  Email: string;
}

/**
 * Stands in for Helo's API in development and browser tests. It behaves as Helo does where Ghost
 * depends on it: a `delegated` channel refuses a marketing message without exactly one recipient
 * and one `List-Unsubscribe` URL, and rewrites that header to a proxy that forwards a one-click
 * POST to Ghost; `simple` templating replaces a `{{ key }}` placeholder only when the message's
 * data has the key; an idempotency key replays its first answer for the same body and answers 409
 * for another; suppressions are held per mail type; and the activity API pages events newest
 * first with a string cursor. Messages are forwarded to Mailpit.
 *
 * Unlike Helo it accepts an http `List-Unsubscribe` URL, as development and test sites have no
 * TLS, and it only renders `simple` and `none` templates.
 */
export class FakeHeloServer extends FakeServer {
  private readonly _messages: SentMessage[] = [];
  // Sorted newest first, on timestamp then event id, as the activity API returns them
  private readonly _events: StoredEvent[] = [];
  private nextSeq = 0;
  private readonly broadcasts = new Map<string, Broadcast>();
  /** One suppression per mail type and address */
  private readonly suppressions = new Map<string, HeloSuppressionReason>();
  private readonly replays = new Map<string, { body: string; status: number; response: unknown }>();
  /** Proxy token to Ghost's unsubscribe URL */
  private readonly unsubscribeUrls = new Map<string, string>();
  private readonly _unsubscribes: ForwardedUnsubscribe[] = [];
  private readonly mailpitUrl: string;
  private _behavior: FakeHeloBehavior;

  constructor(
    options: { port?: number; mailpitUrl?: string; behavior?: Partial<FakeHeloBehavior> } = {},
  ) {
    super({ port: options.port, debugNamespace: 'e2e:fake-helo' });
    this.mailpitUrl = options.mailpitUrl ?? 'http://localhost:8025';
    this._behavior = { ...DEFAULT_BEHAVIOR };
    this.configure(options.behavior ?? {});
  }

  get messages(): SentMessage[] {
    return [...this._messages];
  }

  get events(): HeloEvent[] {
    return this._events.map((stored) => stored.event);
  }

  get unsubscribes(): ForwardedUnsubscribe[] {
    return [...this._unsubscribes];
  }

  get behavior(): FakeHeloBehavior {
    return { ...this._behavior };
  }

  configure(patch: Partial<FakeHeloBehavior>): FakeHeloBehavior {
    const next = { ...this._behavior, ...behaviorSchema.partial().parse(patch) };

    for (const [min, max] of [
      ['minResponseDelayMs', 'maxResponseDelayMs'],
      ['minOpenDelaySeconds', 'maxOpenDelaySeconds'],
    ] as const) {
      if (next[min] > next[max]) {
        throw new Error(`${min} must not exceed ${max}`);
      }
    }

    this._behavior = next;
    return this.behavior;
  }

  clearMessages(): void {
    this._messages.length = 0;
  }

  /** Records an event as if Helo wrote it, e.g. a complaint for a test to process */
  addEvent(event: Pick<HeloEvent, 'eventType' | 'recipients'> & Partial<HeloEvent>): HeloEvent {
    const stored: HeloEvent = {
      eventId: crypto.randomUUID(),
      messageId: crypto.randomUUID(),
      channelId: FAKE_HELO_CHANNEL_ID,
      mailType: 'broadcast',
      timestamp: new Date().toISOString(),
      subject: '',
      tags: [],
      metadata: {},
      details: {},
      ...event,
    };
    this.insertEvent(stored);
    return stored;
  }

  /** Suppresses the address as Helo would: an unsubscribe holds broadcasts, anything else both */
  suppress(email: string, reason: HeloSuppressionReason = 'bounce'): void {
    const mailTypes: HeloMailType[] =
      reason === 'unsubscribe' ? ['broadcast'] : ['broadcast', 'transactional'];
    for (const mailType of mailTypes) {
      this.suppressions.set(suppressionKey(mailType, email), reason);
    }
  }

  /** The reason Helo holds the address for under this mail type, if any */
  suppression(email: string, mailType: HeloMailType): HeloSuppressionReason | null {
    return this.suppressions.get(suppressionKey(mailType, email)) ?? null;
  }

  reset(): void {
    this.clearMessages();
    this._events.length = 0;
    this.broadcasts.clear();
    this.suppressions.clear();
    this.replays.clear();
    this.unsubscribeUrls.clear();
    this._unsubscribes.length = 0;
  }

  protected setupRoutes(): void {
    const json = express.json({ limit: '50mb' });

    // The unsubscribe proxy and the fake's own controls take no API key
    this.app.post('/u/:token', (req, res) => {
      void this.forwardUnsubscribe(req.params.token).then((status) => res.sendStatus(status));
    });
    this.app.get('/u/:token', (req, res) => {
      const url = this.unsubscribeUrls.get(req.params.token);
      if (url) {
        res.redirect(302, url);
      } else {
        res.sendStatus(404);
      }
    });

    this.app.get('/__fake/config', (_req, res) => {
      res.status(200).json(this.behavior);
    });
    this.app.patch('/__fake/config', json, (req, res) => {
      try {
        res.status(200).json(this.configure(req.body as Partial<FakeHeloBehavior>));
      } catch (err) {
        res.status(400).json({ message: err instanceof Error ? err.message : String(err) });
      }
    });
    this.app.post('/__fake/reset', (_req, res) => {
      this.reset();
      res.status(200).json({ message: 'Reset' });
    });
    this.app.post('/__fake/suppressions', json, (req, res) => {
      const { email, reason } = req.body as { email?: unknown; reason?: HeloSuppressionReason };
      if (typeof email !== 'string') {
        res.status(400).json({ message: 'email is required' });
        return;
      }
      this.suppress(email, reason);
      res.status(200).json({ message: 'Suppressed' });
    });

    this.app.use((req, res, next) => {
      if (!/^Bearer \S+/.test(req.get('Authorization') ?? '')) {
        respondProblem(res, new HeloProblem(401, 'unauthorized', 'Missing API key'));
        return;
      }
      const channelId = req.get('X-Helo-Channel-Id');
      if (channelId && channelId !== FAKE_HELO_CHANNEL_ID) {
        respondProblem(
          res,
          new HeloProblem(403, 'forbidden', 'The API key cannot use this channel'),
        );
        return;
      }
      next();
    });

    this.route('get', '/channels', () => ({ totalCount: 1, results: [this.channel()] }));
    this.route('get', '/channels/:id', (req) => {
      if (req.params.id !== FAKE_HELO_CHANNEL_ID) {
        throw new HeloProblem(404, 'not_found', 'Channel not found');
      }
      return this.channel();
    });

    this.app.post('/send/broadcast', json, (req, res) => {
      this.send(req, res, () => this.sendBroadcast(req));
    });
    this.app.post('/send/broadcast/message', json, (req, res) => {
      this.send(req, res, () => this.sendMessage(req, 'broadcast'));
    });
    this.app.post('/send/transactional', json, (req, res) => {
      this.send(req, res, () => this.sendMessage(req, 'transactional'));
    });

    this.route('get', '/activity/events', (req) => this.listEvents(req));

    this.route('get', '/broadcasts/:id', (req) => {
      const broadcast = this.broadcast(req.params.id);
      return {
        id: broadcast.id,
        createdAt: broadcast.createdAt,
        // Delivery is immediate, so a broadcast is finished as soon as it's accepted
        status: 'completed',
        subject: broadcast.subject,
        completion: '100%',
        messages: broadcast.messages,
      };
    });
    this.route('get', '/broadcasts/:id/failures', (req) =>
      page(this.broadcast(req.params.id).failures, req),
    );
    this.route('get', '/broadcasts/:id/suppressions', (req) =>
      page(this.broadcast(req.params.id).suppressions, req),
    );

    this.route('get', '/suppressions', (req) => {
      const query = req.query as Record<string, string | undefined>;
      const mailType = this.requireChannelAndMailType(query.channelId, query.mailType);
      const results = [...this.suppressions]
        .map(([key, reason]) => ({ key: key.split(' '), reason }))
        .filter(
          ({ key, reason }) =>
            key[0] === mailType &&
            (!query.email || key[1] === query.email) &&
            (!query.reason || reason === query.reason),
        )
        .map(({ key, reason }) => ({ email: key[1], reason, createdAt: new Date().toISOString() }));
      return page(results, req);
    });
    this.route(
      'post',
      '/suppressions',
      (req) => {
        const { channelId, mailType, emails } = req.body as Record<string, unknown>;
        const type = this.requireChannelAndMailType(channelId, mailType);
        return {
          results: stringList(emails).map((email) => {
            this.suppressions.set(suppressionKey(type, email), 'manual');
            return { email, success: true };
          }),
        };
      },
      json,
    );
    this.route(
      'post',
      '/suppressions/remove',
      (req) => {
        const { channelId, mailType, emails } = req.body as Record<string, unknown>;
        const type = this.requireChannelAndMailType(channelId, mailType);
        return { results: stringList(emails).map((email) => this.removeSuppression(type, email)) };
      },
      json,
    );

    this.app.use((req, res) => {
      this.debug(`Unhandled route: ${req.method} ${req.originalUrl}`);
      respondProblem(res, new HeloProblem(404, 'not_found', 'The fake Helo API has no such route'));
    });

    // A body express couldn't parse
    this.app.use(
      (
        err: Error & { type?: string },
        _req: express.Request,
        res: express.Response,
        next: express.NextFunction,
      ) => {
        if (err.type === 'entity.parse.failed') {
          respondProblem(res, new HeloProblem(400, 'invalid_json', err.message));
        } else if (err.type === 'entity.too.large') {
          respondProblem(res, new HeloProblem(413, 'request_too_large', err.message));
        } else {
          next(err);
        }
      },
    );
  }

  /** A JSON route that answers after the configured delay, or with the problem it throws */
  private route(
    method: 'get' | 'post',
    path: string,
    handle: (req: express.Request) => unknown,
    ...middleware: express.RequestHandler[]
  ): void {
    this.app[method](path, ...middleware, (req: express.Request, res: express.Response) => {
      try {
        const body = handle(req);
        this.respondLater(() => res.status(200).json(body));
      } catch (err) {
        this.respondLater(() => respondProblem(res, err));
      }
    });
  }

  private channel() {
    return {
      id: FAKE_HELO_CHANNEL_ID,
      name: 'Fake Helo channel',
      unsubscribeMode: this._behavior.unsubscribeMode,
    };
  }

  private broadcast(id: string): Broadcast {
    const broadcast = this.broadcasts.get(id);
    if (!broadcast) {
      throw new HeloProblem(404, 'not_found', 'Broadcast not found');
    }
    return broadcast;
  }

  private requireChannelAndMailType(channelId: unknown, mailType: unknown): HeloMailType {
    if (channelId !== FAKE_HELO_CHANNEL_ID) {
      throw new HeloProblem(400, 'validation_failed', 'channelId must be the fake channel');
    }
    if (mailType !== 'broadcast' && mailType !== 'transactional') {
      throw new HeloProblem(
        400,
        'validation_failed',
        'mailType must be broadcast or transactional',
      );
    }
    return mailType;
  }

  /**
   * Helo removes whatever the mail type holds for the address, except a complaint or an
   * unsubscribe, and answers `success: false` for those and for an address it doesn't hold
   */
  private removeSuppression(mailType: HeloMailType, email: string) {
    const key = suppressionKey(mailType, email);
    const reason = this.suppressions.get(key);
    if (!reason) {
      return { email, success: false, message: 'Recipient is not suppressed' };
    }
    if (reason === 'complaint') {
      return {
        email,
        success: false,
        message: 'Suppressions due to spam complaints cannot be removed',
      };
    }
    if (reason === 'unsubscribe') {
      return {
        email,
        success: false,
        message: 'Suppressions due to unsubscribes cannot be removed',
      };
    }
    this.suppressions.delete(key);
    return { email, success: true };
  }

  /**
   * A send endpoint: fails on demand, replays an idempotency key's first answer for the same body,
   * answers 409 for another, and otherwise answers what `accept` returns or throws
   */
  private send(req: express.Request, res: express.Response, accept: () => unknown): void {
    if (Math.random() < this._behavior.sendFailureRate) {
      this.debug('Failing send request on purpose');
      this.respondLater(() =>
        respondProblem(
          res,
          new HeloProblem(503, 'service_unavailable', 'API temporarily unavailable'),
        ),
      );
      return;
    }

    const key = req.get('X-Helo-Idempotency-Key');
    const replayKey = key ? `${req.path} ${key}` : null;
    const serialized = JSON.stringify(req.body);
    const earlier = replayKey ? this.replays.get(replayKey) : undefined;
    if (earlier) {
      this.respondLater(() => {
        if (earlier.body === serialized) {
          res.status(earlier.status).json(earlier.response);
        } else {
          respondProblem(
            res,
            new HeloProblem(
              409,
              'idempotency_conflict',
              'The idempotency key was used for another request',
            ),
          );
        }
      });
      return;
    }

    let status = 200;
    let response: unknown;
    try {
      response = accept();
    } catch (err) {
      const problem =
        err instanceof HeloProblem
          ? err
          : new HeloProblem(500, 'error', err instanceof Error ? err.message : String(err));
      status = problem.status;
      response = problemBody(problem);
    }
    // Helo replays a refusal it made after reading the request, as it does an acceptance
    if (replayKey && status < 500) {
      this.replays.set(replayKey, { body: serialized, status, response });
    }
    this.respondLater(() => res.status(status).json(response));
  }

  private sendBroadcast(req: express.Request) {
    const body = req.body as Record<string, unknown>;
    const template = asRecord(body.template);
    const mode = checkMode(template.mode);
    const messages = Array.isArray(body.messages) ? body.messages.map(asRecord) : [];
    if (messages.length === 0) {
      throw new HeloProblem(422, 'validation_failed', 'A broadcast needs at least one message');
    }

    const inputs = messages.map((message): MessageInput => {
      const input = {
        to: addresses(message.to),
        subject: stringOr(template.subject),
        html: stringOr(template.html),
        text: stringOr(template.text),
        headers: { ...stringRecord(body.headers), ...stringRecord(message.headers) },
        data: checkData(message.data),
      };
      this.checkMarketingMessage(input);
      return input;
    });

    const broadcast: Broadcast = {
      id: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      subject: stringOr(template.subject),
      messages: inputs.length,
      failures: [],
      suppressions: [],
    };
    this.broadcasts.set(broadcast.id, broadcast);

    inputs.forEach((input, messageIndex) => {
      const recipient = input.to[0];
      if (this.isSuppressed('broadcast', recipient.email)) {
        broadcast.suppressions.push(recipient.email);
        broadcast.failures.push({
          recipients: { to: input.to },
          messageIndex,
          errorCode: 'recipients_suppressed',
          errorMessage: 'All recipients are suppressed',
        });
        return;
      }
      if (Math.random() < this._behavior.messageFailureRate) {
        broadcast.failures.push({
          recipients: { to: input.to },
          messageIndex,
          errorCode: 'send_failed',
          errorMessage: 'The fake failed this message on purpose',
        });
        return;
      }
      this.deliver(req, body, input, mode, 'broadcast', broadcast.id);
    });

    return { status: 'accepted', broadcastId: broadcast.id };
  }

  private sendMessage(req: express.Request, mailType: HeloMailType) {
    const body = req.body as Record<string, unknown>;
    const template = body.template === undefined ? null : asRecord(body.template);
    const mode = template ? checkMode(template.mode) : 'none';
    const input: MessageInput = {
      to: addresses(body.to),
      subject: stringOr(template?.subject ?? body.subject),
      html: stringOr(template?.html ?? body.html),
      text: stringOr(template?.text ?? body.text),
      headers: stringRecord(body.headers),
      data: template ? checkData(template.data) : null,
    };
    if (input.to.length === 0) {
      throw new HeloProblem(422, 'validation_failed', 'A message needs a recipient');
    }
    if (mailType === 'broadcast') {
      this.checkMarketingMessage(input);
    }
    if (input.to.every(({ email }) => this.isSuppressed(mailType, email))) {
      throw new HeloProblem(422, 'recipients_suppressed', 'All recipients are suppressed');
    }

    const delivered = this.deliver(req, body, input, mode, mailType, null);
    return { status: 'accepted', messageId: delivered.id };
  }

  /** What Helo requires of each marketing message on a channel that leaves unsubscribes to Ghost */
  private checkMarketingMessage(input: MessageInput): void {
    if (this._behavior.unsubscribeMode === 'helo') {
      return;
    }
    if (input.to.length !== 1) {
      throw new HeloProblem(
        422,
        'validation_failed',
        'A marketing message needs exactly one recipient',
      );
    }
    if (!unsubscribeUrlOf(input.headers)) {
      throw new HeloProblem(
        422,
        'validation_failed',
        'A marketing message needs a List-Unsubscribe header with exactly one http(s) URL',
      );
    }
  }

  private isSuppressed(mailType: HeloMailType, email: string): boolean {
    return this.suppressions.has(suppressionKey(mailType, email));
  }

  /** Renders a message for its first recipient, stores it, simulates events and forwards it */
  private deliver(
    req: express.Request,
    body: Record<string, unknown>,
    input: MessageInput,
    mode: string,
    mailType: HeloMailType,
    broadcastId: string | null,
  ): SentMessage {
    const render = (content: string) => {
      return mode === 'simple' && input.data ? renderSimple(content, input.data) : content;
    };
    const headers = { ...input.headers };
    const unsubscribeUrl = unsubscribeUrlOf(headers);
    if (unsubscribeUrl && mailType === 'broadcast') {
      // Helo sets List-Unsubscribe-Post itself, and drops a sender's copy
      for (const name of Object.keys(headers)) {
        if (/^list-unsubscribe(-post)?$/i.test(name)) {
          delete headers[name];
        }
      }
      headers['List-Unsubscribe'] =
        this._behavior.unsubscribeMode === 'delegated'
          ? `<${this.proxyUrl(req, unsubscribeUrl)}>`
          : `<${unsubscribeUrl}>`;
      headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }

    const message: SentMessage = {
      id: crypto.randomUUID(),
      mailType,
      broadcastId,
      from: addresses([body.from])[0] ?? { email: '' },
      to: input.to[0].email,
      replyTo: addresses(body.replyTo),
      subject: render(input.subject),
      html: render(input.html),
      text: render(input.text),
      headers,
      unsubscribeUrl,
      tags: stringList(body.tags),
      metadata: stringRecord(body.metadata),
      trackOpens: asRecord(body.tracking).opens === true,
      timestamp: new Date(),
    };
    this._messages.push(message);
    this.debug(`Stored ${mailType} message ${message.id} to ${message.to}`);

    this.pruneEvents();
    this.simulateRecipient(message);
    this.forwardToMailPit(message, input.to[0]).catch((err) => {
      this.debug('Failed to forward to Mailpit:', err);
    });
    return message;
  }

  private proxyUrl(req: express.Request, unsubscribeUrl: string): string {
    const token = crypto.randomUUID();
    this.unsubscribeUrls.set(token, unsubscribeUrl);
    const base = this._behavior.publicUrl || `${req.protocol}://${req.get('host')}`;
    return `${base.replace(/\/$/, '')}/u/${token}`;
  }

  private simulateRecipient(message: SentMessage): void {
    const behavior = this._behavior;
    const now = Date.now();
    const base = {
      messageId: message.id,
      mailType: message.mailType,
      subject: message.subject,
      recipients: [message.to],
      tags: message.tags,
      metadata: message.metadata,
    };

    if (Math.random() < behavior.bouncedRate) {
      this.addEvent({
        ...base,
        eventType: 'bounced',
        timestamp: new Date(now).toISOString(),
        details: {
          type: 'Hard',
          subType: 'General',
          code: 'smtp; 550 5.1.1 The email account that you tried to reach does not exist',
        },
      });
      // Helo suppresses an address that hard-bounces
      this.suppress(message.to, 'bounce');
      return;
    }

    this.addEvent({ ...base, eventType: 'delivered', timestamp: new Date(now).toISOString() });

    if (message.trackOpens && Math.random() < behavior.openedRate) {
      // Future-dated opens stay hidden from the activity API until their time comes
      const delay = randomBetween(behavior.minOpenDelaySeconds, behavior.maxOpenDelaySeconds);
      this.addEvent({
        ...base,
        eventType: 'opened',
        timestamp: new Date(now + delay * 1000).toISOString(),
      });
    }
  }

  private insertEvent(event: HeloEvent): void {
    const stored = { seq: (this.nextSeq += 1), event };
    const index = firstIndex(this._events, (other) => newestFirst(stored.event, other.event) < 0);
    this._events.splice(index, 0, stored);
  }

  private pruneEvents(): void {
    const cutoff = Date.now() - this._behavior.eventRetentionHours * 3600 * 1000;
    const kept = this._events.filter(({ event }) => Date.parse(event.timestamp) >= cutoff);
    this._events.splice(0, this._events.length, ...kept);
  }

  /**
   * `GET /activity/events` as helo-activity answers it: the channel's events carrying every tag
   * given, newest first on timestamp then event id, with a cursor after the last event of a page
   * whenever more match. The old `after` is refused, and nothing later than now is returned.
   */
  private listEvents(req: express.Request) {
    const query = req.query as Record<string, string | undefined>;
    if (query.after !== undefined) {
      throw new HeloProblem(
        400,
        'validation_failed',
        '`after` is no longer supported; use `cursor`',
      );
    }
    if (query.channelId && query.channelId !== FAKE_HELO_CHANNEL_ID) {
      throw new HeloProblem(403, 'forbidden', 'The API key cannot use this channel');
    }
    const list = (value: string | undefined) => (value ? value.split(',') : null);
    const tags = list(query.tags);
    const eventTypes = list(query.eventTypes);
    const start = query.startDate ? Date.parse(query.startDate) : -Infinity;
    const end = Math.min(query.endDate ? Date.parse(query.endDate) : Infinity, Date.now());
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), MAX_EVENT_PAGE_SIZE);
    if (Number.isNaN(start) || Number.isNaN(end)) {
      throw new HeloProblem(400, 'validation_failed', 'startDate and endDate must be ISO dates');
    }

    const matching = this._events
      .map(({ event }) => event)
      .filter((event) => {
        const timestamp = Date.parse(event.timestamp);
        return (
          timestamp >= start &&
          timestamp <= end &&
          (!tags || tags.every((tag) => event.tags.includes(tag))) &&
          (!eventTypes || eventTypes.includes(event.eventType))
        );
      });

    const after = query.cursor ? parseCursor(query.cursor) : null;
    const remaining = after ? matching.filter((event) => newestFirst(event, after) > 0) : matching;
    const results = remaining.slice(0, limit);
    const last = results.at(-1);

    return {
      totalCount: matching.length,
      ...(last && results.length < remaining.length ? { cursor: encodeCursor(last) } : {}),
      results,
    };
  }

  private async forwardUnsubscribe(token: string): Promise<number> {
    const target = this.unsubscribeUrls.get(token);
    if (!target) {
      return 404;
    }
    const url = new URL(target);
    const record: ForwardedUnsubscribe = { url: target };
    const body = 'List-Unsubscribe=One-Click';

    await new Promise<void>((resolve) => {
      const client = url.protocol === 'https:' ? https : http;
      // Plain http.request so the Host header can differ from the host we connect to
      const request = client.request(
        {
          method: 'POST',
          host: this._behavior.forwardHost || url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          servername: url.hostname,
          headers: {
            Host: url.host,
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(body),
            'User-Agent': 'fake-helo unsubscribe proxy',
          },
          timeout: 10_000,
        },
        (response) => {
          response.resume();
          record.status = response.statusCode;
          resolve();
        },
      );
      request.on('timeout', () => request.destroy(new Error('Timed out')));
      request.on('error', (err) => {
        record.error = err.message;
        resolve();
      });
      request.end(body);
    });

    this.debug(`Forwarded unsubscribe ${target}: ${record.status ?? record.error}`);
    this._unsubscribes.push(record);
    if (this._unsubscribes.length > MAX_RECORDED_UNSUBSCRIBES) {
      this._unsubscribes.shift();
    }
    // Helo answers the reader whatever Ghost answered it
    return record.status && record.status < 400 ? 200 : 502;
  }

  private async forwardToMailPit(message: SentMessage, recipient: MailAddress): Promise<void> {
    const filteredHeaders: Record<string, string> = {
      'X-Helo-Message-Id': `<${message.id}@fake.helo.test>`,
    };
    for (const [key, value] of Object.entries(message.headers)) {
      if (!RESERVED_HEADERS.has(key.toLowerCase())) {
        filteredHeaders[key] = value;
      }
    }

    const response = await fetch(`${this.mailpitUrl}/api/v1/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        From: toMailPit(message.from),
        To: [toMailPit(recipient)],
        Subject: message.subject,
        HTML: message.html,
        Text: message.text,
        ...(message.replyTo.length > 0 ? { ReplyTo: message.replyTo.map(toMailPit) } : {}),
        Headers: filteredHeaders,
      }),
    });
    if (!response.ok) {
      this.debug(
        `Mailpit forward failed for ${recipient.email}: ${response.status} ${await response.text()}`,
      );
    }
  }

  private respondLater(respond: () => void): void {
    const { minResponseDelayMs, maxResponseDelayMs } = this._behavior;
    const delay = randomBetween(minResponseDelayMs, maxResponseDelayMs);
    if (delay > 0) {
      setTimeout(respond, delay);
    } else {
      respond();
    }
  }
}

function suppressionKey(mailType: HeloMailType, email: string): string {
  return `${mailType} ${email}`;
}

function problemBody(problem: HeloProblem) {
  return {
    status: problem.status,
    code: problem.code,
    detail: problem.message,
    requestId: crypto.randomUUID(),
  };
}

function respondProblem(res: express.Response, err: unknown): void {
  const problem =
    err instanceof HeloProblem
      ? err
      : new HeloProblem(500, 'error', err instanceof Error ? err.message : String(err));
  res.status(problem.status).type('application/problem+json').json(problemBody(problem));
}

/** Rejects a template mode Helo doesn't know, or one the fake doesn't render */
function checkMode(mode: unknown): string {
  if (mode === 'liquid' || mode === undefined) {
    throw new HeloProblem(
      400,
      'unsupported_by_fake',
      'The fake Helo renders only simple and none templates',
    );
  }
  if (typeof mode !== 'string' || !TEMPLATE_MODES.has(mode)) {
    throw new HeloProblem(
      400,
      'invalid_json',
      `Unknown template mode ${JSON.stringify(mode ?? null)}`,
    );
  }
  return mode;
}

/** `simple` mode refuses data that isn't a flat map of scalars */
function checkData(data: unknown): Record<string, unknown> {
  const values = asRecord(data);
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'object' && value !== null) {
      throw new HeloProblem(
        422,
        'validation_failed',
        `Template data "${key}" must not be an object or array`,
      );
    }
  }
  return values;
}

/** `simple` mode: one pass, keys missing from the data and everything else left as written */
function renderSimple(content: string, data: Record<string, unknown>): string {
  return content.replace(PLACEHOLDER, (whole, key: string) => {
    return key in data ? String(data[key] ?? '') : whole;
  });
}

/** The one http(s) URL in a `List-Unsubscribe` header, or null for any other value */
function unsubscribeUrlOf(headers: Record<string, string>): string | null {
  const name = Object.keys(headers).find((key) => key.toLowerCase() === 'list-unsubscribe');
  const match = name ? /^<(https?:\/\/[^>\s]+)>$/.exec(headers[name].trim()) : null;
  return match?.[1] ?? null;
}

function page<T>(items: T[], req: express.Request) {
  const query = req.query as Record<string, string | undefined>;
  const offset = Math.max(Number(query.offset) || 0, 0);
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), MAX_LIST_PAGE_SIZE);
  return { totalCount: items.length, results: items.slice(offset, offset + limit) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringRecord(value: unknown): Record<string, string> {
  return Object.fromEntries(
    Object.entries(asRecord(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function stringOr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function addresses(value: unknown): MailAddress[] {
  return (Array.isArray(value) ? value : [])
    .map(asRecord)
    .filter((address) => typeof address.email === 'string')
    .map((address) => ({
      email: address.email as string,
      ...(typeof address.name === 'string' ? { name: address.name } : {}),
    }));
}

function toMailPit({ email, name }: MailAddress): MailPitAddress {
  return { Name: name ?? '', Email: email };
}

function newestFirst(
  a: Pick<HeloEvent, 'timestamp' | 'eventId'>,
  b: Pick<HeloEvent, 'timestamp' | 'eventId'>,
): number {
  return Date.parse(b.timestamp) - Date.parse(a.timestamp) || b.eventId.localeCompare(a.eventId);
}

function encodeCursor(event: Pick<HeloEvent, 'timestamp' | 'eventId'>): string {
  return Buffer.from(JSON.stringify([Date.parse(event.timestamp), event.eventId])).toString(
    'base64url',
  );
}

function parseCursor(cursor: string): Pick<HeloEvent, 'timestamp' | 'eventId'> {
  try {
    const [timestamp, eventId] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [
      number,
      string,
    ];
    return { timestamp: new Date(timestamp).toISOString(), eventId };
  } catch {
    throw new HeloProblem(400, 'validation_failed', 'Invalid cursor');
  }
}

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

/** Index of the first item matching a predicate that is false for a prefix and true after it */
function firstIndex<T>(items: T[], matches: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (matches(items[mid])) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  return low;
}
