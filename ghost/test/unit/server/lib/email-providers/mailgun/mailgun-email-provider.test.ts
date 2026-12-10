import assert from 'node:assert/strict';
import type { ProviderEmailEvent } from '../../../../../../core/server/lib/email-providers/events';
import {
  MAILGUN_STREAM_TAGS,
  mailgunTags,
  type MailgunApiClient,
  type MailgunClientEvent,
} from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-api';
import { createMailgunEventSource } from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-event-source';
import {
  createMailgunSender,
  failureForStatus,
  responseStatus,
} from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-sender';
import { runEmailProviderContractTests } from '../../../../../utils/email-provider-contract';
import { createMailgunHarness } from './mailgun-harness';

describe('Mailgun email provider', function () {
  runEmailProviderContractTests(createMailgunHarness, { describe, it });

  describe('failureForStatus', function () {
    it.each([
      [null, 'outcome-unknown'],
      [408, 'outcome-unknown'],
      [504, 'outcome-unknown'],
      [429, 'transient'],
      [500, 'transient'],
      [503, 'transient'],
      [400, 'permanent'],
      [401, 'permanent'],
      [404, 'permanent'],
    ] as const)('treats status %s as %s', function (status, failure) {
      assert.equal(failureForStatus(status), failure);
    });
  });

  describe('responseStatus', function () {
    it.each([
      [{ status: 400, message: 'ECONNRESET', details: 'socket hang up' }, null],
      [{ status: 400, message: 'ETIMEDOUT', details: 'timeout of 60000ms exceeded' }, null],
      [{ status: 400, message: 'ECONNABORTED', details: 'timeout of 60000ms exceeded' }, null],
      [{ status: 400, message: 'ERR_NETWORK', details: 'Network Error' }, null],
      [{ status: 400, message: 'Bad Request', details: "'to' parameter is missing" }, 400],
      [{ status: 400, message: 'ERR_BAD_REQUEST', details: 'Forbidden' }, 400],
      [{ status: 502, message: 'ERR_BAD_RESPONSE', details: '' }, 502],
      [{ status: 503, message: 'Service Unavailable', details: '' }, 503],
      [{ status: '502', message: 'Bad Gateway', details: '' }, null],
    ])('reads %o as status %s', function (error, status) {
      assert.equal(responseStatus(error), status);
    });
  });

  it('tags each stream the way email analytics filters it', function () {
    assert.deepEqual(MAILGUN_STREAM_TAGS, {
      newsletters: 'bulk-email',
      automations: 'automation-email',
      gifts: 'gift-delivery',
    });
  });

  describe('a newsletter batch the client fails', function () {
    /** Sends a one-recipient batch through a client whose send throws `thrown` */
    async function failedBatch(thrown: unknown) {
      return failedBatchWith(async () => {
        throw thrown;
      });
    }

    /** Sends a one-recipient batch through a client whose send is `send` */
    async function failedBatchWith(send: () => Promise<unknown>) {
      const mailgunClient = {
        isConfigured: () => true,
        getBatchSize: () => 1000,
        send,
      } as unknown as MailgunApiClient;
      const sender = createMailgunSender({
        mailgunClient,
        config: { get: () => undefined },
        recipientVerificationError: () => new Error('unexpected'),
      });
      return sender
        .sendBatch(
          {
            emailId: 'email-id',
            from: 'site@example.com',
            replyTo: null,
            subject: 'Hello',
            html: '<p>Hello</p>',
            plaintext: 'Hello',
            replacementDefinitions: [],
            recipients: [
              {
                email: 'member@example.com',
                replacements: [],
              },
            ],
          },
          {
            openTrackingEnabled: false,
            clickTrackingEnabled: false,
          },
        )
        .then(
          () => assert.fail('the batch should fail'),
          (err: unknown) => err as Record<string, unknown>,
        );
    }

    it('calls a refusal without a message "Mailgun Error"', async function () {
      const err = await failedBatch({
        error: {
          status: 400,
          message: '',
          details: 'from parameter is missing',
        },
        messageData: { to: ['member@example.com'] },
      });

      assert.equal(err.message, 'Mailgun Error: from parameter is missing');
    });

    it('wraps an error that is not a Mailgun refusal as Ghost always has', async function () {
      const err = await failedBatch(new Error('Unknown Error'));

      assert.equal(err.code, 'BULK_EMAIL_SEND_FAILED');
      assert.equal(err.message, 'Unknown Error');
      // EmailError's default for an error that names no status, as Ghost saved before
      assert.equal(err.statusCode, 500);
      assert.equal(err.context, 'Mailgun Error');
      assert.equal(err.errorDetails, undefined);
      assert.equal(err.failure, 'outcome-unknown');
    });

    it('fails a batch Mailgun accepts without an id as Ghost always has', async function () {
      const err = await failedBatchWith(async () => ({ message: 'Queued' }));

      assert.equal(err.code, 'BULK_EMAIL_SEND_FAILED');
      assert.equal(err.message, 'Mailgun accepted the batch without returning a message id');
      assert.equal(err.statusCode, 500);
      assert.equal(err.context, 'Mailgun Error');
      assert.equal(err.failure, 'outcome-unknown');
    });

    it('calls an error without a message "Mailgun Error"', async function () {
      const err = await failedBatch(new Error(''));

      assert.equal(err.message, 'Mailgun Error');
    });

    it('keeps the context of an error that is not a Mailgun refusal', async function () {
      const err = await failedBatch(Object.assign(new Error('Unknown Error'), { context: 'Lost' }));

      assert.equal(err.context, 'Lost');
    });
  });

  it("adds the site's configured tag to a stream's tag", function () {
    const config = { get: (key: string) => (key === 'bulkEmail:mailgun:tag' ? 'site-tag' : null) };

    assert.deepEqual(mailgunTags(config, 'automations'), ['automation-email', 'site-tag']);
  });

  it.each([undefined, ''])('adds no site tag when it is configured as %o', function (siteTag) {
    const config = { get: () => siteTag };

    assert.deepEqual(mailgunTags(config, 'gifts'), ['gift-delivery']);
  });

  /** Passes events through the Mailgun event source as `MailgunClient.fetchEvents` returned them */
  async function readThroughEventSource(
    events: MailgunClientEvent[],
  ): Promise<ProviderEmailEvent[]> {
    const mailgunClient = {
      fetchEvents: async (
        _query: unknown,
        batchHandler: (batch: MailgunClientEvent[]) => Promise<void>,
      ) => {
        await batchHandler(events);
        return undefined;
      },
    } as unknown as MailgunApiClient;
    const received: ProviderEmailEvent[] = [];

    await createMailgunEventSource({
      mailgunClient,
      config: { get: () => undefined },
    }).fetchEvents({
      stream: 'newsletters',
      begin: new Date('2026-11-30T00:00:00Z'),
      end: new Date('2026-12-02T00:00:00Z'),
      types: ['delivered', 'failed'],
      maxEvents: Infinity,
      batchHandler: async (batch) => {
        received.push(...batch);
      },
    });

    return received;
  }

  describe('the events query', function () {
    /** Reads one stream's events and records what was asked of `MailgunClient.fetchEvents` */
    async function fetchThroughEventSource(clientResult: unknown) {
      const calls: unknown[][] = [];
      const mailgunClient = {
        fetchEvents: async (...args: unknown[]) => {
          calls.push(args);
          return clientResult;
        },
      } as unknown as MailgunApiClient;
      const signal = new AbortController().signal;

      const result = await createMailgunEventSource({
        mailgunClient,
        config: {
          get: (key: string) => (key === 'bulkEmail:mailgun:tag' ? 'site-tag' : undefined),
        },
      }).fetchEvents({
        stream: 'automations',
        begin: new Date('2021-02-25T12:00:00Z'),
        end: new Date('2021-02-25T14:00:00Z'),
        types: ['delivered', 'opened'],
        maxEvents: 1000,
        signal,
        batchHandler: async () => {},
      });

      return { calls, signal, result };
    }

    it("asks Mailgun for the stream's events in the window, oldest first, 300 a page", async function () {
      const { calls, signal } = await fetchThroughEventSource(undefined);

      assert.equal(calls.length, 1);
      const [query, batchHandler, fetchOptions] = calls[0];
      assert.deepEqual(query, {
        limit: 300,
        event: 'delivered OR opened',
        tags: 'automation-email AND site-tag',
        begin: 1614254400,
        end: 1614261600,
        ascending: 'yes',
      });
      assert.equal(typeof batchHandler, 'function');
      assert.deepEqual(fetchOptions, { maxEvents: 1000, signal });
    });

    it("returns the client's safe cursor and whether the fetch was interrupted", async function () {
      const safeCursor = new Date('2021-02-25T13:00:00Z');

      assert.deepEqual((await fetchThroughEventSource({ safeCursor, interrupted: true })).result, {
        safeCursor,
        interrupted: true,
      });
      assert.deepEqual((await fetchThroughEventSource(undefined)).result, {
        safeCursor: null,
        interrupted: false,
      });
    });
  });

  it('marks only previous bounces and complaints as suppressed', async function () {
    const failure = (code: number): MailgunClientEvent => ({
      id: `event-${code}`,
      type: 'failed',
      severity: 'permanent',
      recipientEmail: 'member@example.com',
      providerId: 'message-id',
      timestamp: new Date('2026-12-01T00:00:00Z'),
      error: {
        code,
        message: 'Not delivering',
        enhancedCode: null,
      },
    });

    const received = await readThroughEventSource([
      failure(605),
      failure(606),
      failure(607),
      failure(550),
    ]);

    assert.deepEqual(
      received.map((event) => [event.error?.code, event.suppressed]),
      [
        [605, true],
        [606, false],
        [607, true],
        [550, false],
      ],
    );
  });

  it('reports message ids without the angle brackets of the Message-Id header', async function () {
    const delivered = (id: string, providerId?: string): MailgunClientEvent => ({
      id,
      type: 'delivered',
      recipientEmail: 'member@example.com',
      emailId: 'email-1',
      providerId,
      timestamp: new Date('2026-12-01T00:00:00Z'),
      error: null,
    });

    const received = await readThroughEventSource([
      delivered('bracketed', '  <message-1@example.com>  '),
      delivered('bare', 'message-2@example.com'),
      delivered('missing'),
    ]);

    assert.deepEqual(
      received.map((event) => [event.id, event.providerId]),
      [
        ['bracketed', 'message-1@example.com'],
        ['bare', 'message-2@example.com'],
        ['missing', null],
      ],
    );
  });

  describe('a refused newsletter batch', function () {
    /** Sends a one-recipient batch through a client that rejects the way `MailgunClient` does */
    async function refusal(error: Record<string, unknown>) {
      const mailgunClient = {
        isConfigured: () => true,
        getBatchSize: () => 1000,
        send: async () => {
          throw {
            error,
            messageData: { to: ['member@example.com'] },
          };
        },
      } as unknown as MailgunApiClient;
      const sender = createMailgunSender({
        mailgunClient,
        config: { get: () => undefined },
        recipientVerificationError: () => new Error('unexpected'),
      });
      return sender
        .sendBatch(
          {
            emailId: 'email-id',
            from: 'site@example.com',
            replyTo: null,
            subject: 'Hello',
            html: '<p>Hello</p>',
            plaintext: 'Hello',
            replacementDefinitions: [],
            recipients: [
              {
                email: 'member@example.com',
                replacements: [],
              },
            ],
          },
          {
            openTrackingEnabled: false,
            clickTrackingEnabled: false,
          },
        )
        .then(
          () => assert.fail('the batch should be refused'),
          (err: unknown) => err as Record<string, unknown>,
        );
    }

    it('keeps the status, message, context and details Ghost saves for the batch', async function () {
      const err = await refusal({
        status: 400,
        message: 'Bad Request',
        details: 'Invalid domain',
      });

      assert.equal(err.code, 'BULK_EMAIL_SEND_FAILED');
      assert.equal(err.failure, 'permanent');
      assert.equal(err.statusCode, 400);
      assert.equal(err.message, 'Bad Request: Invalid domain');
      assert.equal(err.context, 'Mailgun Error 400: Invalid domain');
      assert.equal(
        err.errorDetails,
        JSON.stringify({
          error: {
            status: 400,
            message: 'Bad Request',
            details: 'Invalid domain',
          },
          messageData: { to: ['member@example.com'] },
        }),
      );
    });

    it("keeps mailgun.js's 400 for a request that got no response, which may have been accepted", async function () {
      const err = await refusal({
        status: 400,
        message: 'ETIMEDOUT',
        details: 'timeout of 60000ms exceeded',
      });

      assert.equal(err.failure, 'outcome-unknown');
      assert.equal(err.statusCode, 400);
    });
  });

  describe('an automation or gift send the client fails', function () {
    /** Sends one automation email or gift through a client whose sends throw `thrown` */
    async function failedSend(method: 'sendMessages' | 'sendSingle', thrown: unknown) {
      const fail = async () => {
        throw thrown;
      };
      const mailgunClient = {
        isConfigured: () => true,
        getBatchSize: () => 1000,
        send: fail,
        sendSingle: fail,
      } as unknown as MailgunApiClient;
      const sender = createMailgunSender({
        mailgunClient,
        config: { get: () => undefined },
        recipientVerificationError: () => new Error('unexpected'),
      });
      const content = {
        from: 'site@example.com',
        replyTo: null,
        subject: 'Hello',
        html: '<p>Hello</p>',
        plaintext: 'Hello',
      };
      const sending =
        method === 'sendMessages'
          ? sender.sendMessages({
              ...content,
              stream: 'automations',
              replacementDefinitions: [],
              trackOpens: false,
              recipients: [
                {
                  key: 'step-1',
                  email: 'member@example.com',
                  replacements: [],
                },
              ],
            })
          : sender.sendSingle({
              ...content,
              stream: 'gifts',
              to: 'member@example.com',
            });
      return sending.then(
        () => assert.fail('the send should fail'),
        (err: unknown) => err as Error & Record<string, unknown>,
      );
    }

    function assertKeepsStackOf(err: Error, cause: Error) {
      for (const frame of cause.stack!.split('\n').slice(1)) {
        assert.ok(err.stack?.includes(frame), `the error's stack should include ${frame}`);
      }
    }

    for (const method of ['sendMessages', 'sendSingle'] as const) {
      it(`${method} keeps a refusal's stack for the logs, without the request`, async function () {
        const refusal = Object.assign(new Error('Forbidden'), {
          status: 403,
          details: 'Domain not allowed',
        });

        const err = await failedSend(method, {
          error: refusal,
          messageData: { to: ['member@example.com'] },
        });

        assert.equal(err.message, 'Forbidden: Domain not allowed');
        assertKeepsStackOf(err, refusal);
        assert.equal('messageData' in err, false);
        assert.equal(err.errorDetails, undefined);
      });

      it(`${method} keeps the stack of an error that is not a Mailgun refusal`, async function () {
        const thrown = new Error('Socket closed');

        const err = await failedSend(method, thrown);

        assert.equal(err.message, 'Socket closed');
        assertKeepsStackOf(err, thrown);
      });
    }
  });
});
