import assert from 'node:assert/strict';
import { ApiError } from '@helo-email/sdk';
import nock from 'nock';
import sinon from 'sinon';
import { EmailProviderError } from '../../../../../../core/server/lib/email-providers/errors';
import {
  createHeloApi,
  failureFor,
  HELO_BASE_URL,
  heloProviderError,
  MAXIMUM_BODY_BYTES,
  readHeloConfig,
  requestTimeoutMs,
  type HeloConfig,
  type SendBroadcastRequest,
  type SendMessageRequest,
} from '../../../../../../core/server/lib/email-providers/helo/helo-api';

const BASE_URL = 'https://helo.example';

const CONFIG: HeloConfig = {
  apiKey: 'helo-key',
  channelId: 'channel-1',
  baseUrl: BASE_URL,
  tag: null,
};

const BROADCAST: SendBroadcastRequest = {
  from: { email: 'site@example.com' },
  template: { subject: 'Hello', html: '<p>Hello</p>' },
  messages: [{ to: [{ email: 'member@example.com' }] }],
};

const MESSAGE: SendMessageRequest = {
  from: { email: 'site@example.com' },
  to: [{ email: 'member@example.com' }],
  subject: 'Hello',
  html: '<p>Hello</p>',
};

function setup(config: HeloConfig | null = CONFIG) {
  let current = config;
  const logging = { error: sinon.stub() };
  const metrics = { metric: sinon.stub().resolves(null) };
  const api = createHeloApi({
    getConfig: () => current,
    userAgent: 'Ghost/6.0.0',
    logging,
    metrics,
  });
  return {
    api,
    logging,
    metrics,
    setConfig(next: HeloConfig | null) {
      current = next;
    },
  };
}

async function rejection(promise: Promise<unknown>): Promise<EmailProviderError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof EmailProviderError, `expected an EmailProviderError, got ${err}`);
    return err;
  }
  assert.fail('expected the request to fail');
}

describe('Helo API', function () {
  beforeEach(function () {
    nock.disableNetConnect();
  });

  afterEach(function () {
    nock.cleanAll();
    nock.enableNetConnect();
  });

  describe('readHeloConfig', function () {
    function configWith(values: Record<string, unknown>) {
      return { get: (key: string) => values[key] };
    }

    it('is null without an API key', function () {
      assert.equal(readHeloConfig(configWith({})), null);
      assert.equal(readHeloConfig(configWith({ 'bulkEmail:helo:apiKey': '' })), null);
    });

    it("defaults to Helo's API and no channel or tag", function () {
      assert.deepEqual(readHeloConfig(configWith({ 'bulkEmail:helo:apiKey': 'key' })), {
        apiKey: 'key',
        channelId: null,
        baseUrl: HELO_BASE_URL,
        tag: null,
      });
    });

    it('reads every key', function () {
      assert.deepEqual(
        readHeloConfig(
          configWith({
            'bulkEmail:helo:apiKey': 'key',
            'bulkEmail:helo:channelId': 'channel',
            'bulkEmail:helo:baseUrl': BASE_URL,
            'bulkEmail:helo:tag': 'site-1',
          }),
        ),
        { apiKey: 'key', channelId: 'channel', baseUrl: BASE_URL, tag: 'site-1' },
      );
    });
  });

  describe('requestTimeoutMs', function () {
    it.each([
      [0, 60_000],
      [1024 * 1024 - 1, 60_000],
      [1.5 * 1024 * 1024, 70_000],
      [MAXIMUM_BODY_BYTES, 510_000],
    ])('gives a %s byte body %s ms', function (bytes, timeout) {
      assert.equal(requestTimeoutMs(bytes), timeout);
    });
  });

  describe('failureFor', function () {
    it.each([
      [400, null, 'permanent'],
      [401, null, 'permanent'],
      [413, null, 'permanent'],
      [422, null, 'permanent'],
      [408, null, 'outcome-unknown'],
      [409, null, 'outcome-unknown'],
      [504, null, 'outcome-unknown'],
      [429, null, 'transient'],
      [500, null, 'transient'],
      [503, null, 'transient'],
      [null, 'ECONNREFUSED', 'transient'],
      [null, 'ENOTFOUND', 'transient'],
      [null, 'EAI_AGAIN', 'transient'],
      [null, 'ECONNRESET', 'outcome-unknown'],
      [null, 'ETIMEDOUT', 'outcome-unknown'],
      [null, null, 'outcome-unknown'],
    ] as const)('treats status %s with network code %s as %s', function (status, code, failure) {
      assert.equal(failureFor(status, code), failure);
    });
  });

  describe('sendBroadcast', function () {
    it('sends to the channel with the idempotency key, and returns the broadcast id', async function () {
      const { api, metrics } = setup();
      const scope = nock(BASE_URL, {
        reqheaders: {
          authorization: 'Bearer helo-key',
          'x-helo-channel-id': 'channel-1',
          'x-helo-idempotency-key': 'batch-1',
          'user-agent': (value) => /^Ghost\/6\.0\.0 helo-email-sdk\//.test(value),
        },
      })
        .post('/send/broadcast', (body) => body.template.subject === 'Hello')
        .reply(200, { status: 'accepted', broadcastId: 'broadcast-1' });

      const accepted = await api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' });

      assert.deepEqual(accepted, { id: 'broadcast-1', delayed: false });
      assert.ok(scope.isDone());
      sinon.assert.calledOnceWithMatch(metrics.metric, 'email-provider-send', {
        statusCode: 200,
        provider: 'helo',
      });
    });

    it('leaves the channel header out when the API key is scoped to one channel', async function () {
      const { api } = setup({ ...CONFIG, channelId: null });
      const scope = nock(BASE_URL, { badheaders: ['x-helo-channel-id'] })
        .post('/send/broadcast')
        .reply(200, { status: 'accepted', broadcastId: 'broadcast-1' });

      await api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' });

      assert.ok(scope.isDone());
    });

    it('treats a delayed broadcast as accepted', async function () {
      const { api } = setup();
      nock(BASE_URL)
        .post('/send/broadcast')
        .reply(200, { status: 'delayed', broadcastId: 'broadcast-1' });

      const accepted = await api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' });

      assert.deepEqual(accepted, { id: 'broadcast-1', delayed: true });
    });

    it("doesn't know the outcome of a 200 it can't read", async function () {
      const { api } = setup();
      nock(BASE_URL).post('/send/broadcast').reply(200, { status: 'accepted' });

      const error = await rejection(api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' }));

      assert.equal(error.failure, 'outcome-unknown');
    });

    it('turns a problem+json error into an EmailProviderError that names the request', async function () {
      const { api, logging, metrics } = setup();
      nock(BASE_URL)
        .post('/send/broadcast')
        .reply(
          422,
          {
            status: 422,
            code: 'validation_failed',
            detail: 'One or more fields were invalid.',
            requestId: 'request-1',
            errors: { subject: [{ message: 'Required' }] },
          },
          { 'content-type': 'application/problem+json' },
        );

      const error = await rejection(api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' }));

      assert.equal(error.failure, 'permanent');
      assert.equal(error.statusCode, 422);
      assert.equal(error.providerCode, 'validation_failed');
      assert.equal(error.message, 'Helo 422: One or more fields were invalid.');
      assert.equal(error.context, 'Helo Error 422, request request-1');
      assert.deepEqual(JSON.parse(error.errorDetails as string), {
        provider: 'helo',
        status: 422,
        errorCode: 'validation_failed',
        requestId: 'request-1',
        errors: { subject: [{ message: 'Required' }] },
      });
      sinon.assert.calledOnceWithExactly(logging.error, error);
      sinon.assert.calledOnceWithMatch(metrics.metric, 'email-provider-send', {
        statusCode: 422,
        provider: 'helo',
      });
    });

    it("reads the request id from Helo's header when the body has none", async function () {
      const { api } = setup();
      nock(BASE_URL)
        .post('/send/broadcast')
        .reply(500, { status: 500, detail: 'Internal error' }, { 'x-request-id': 'request-2' });

      const error = await rejection(api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' }));

      assert.equal(error.context, 'Helo Error 500, request request-2');
    });

    it('fails a 503 as transient without retrying it', async function () {
      const { api } = setup();
      // Retry-After: 0 keeps the test fast if the SDK ever does retry
      const scope = nock(BASE_URL)
        .post('/send/broadcast')
        .times(2)
        .reply(503, {}, { 'Retry-After': '0' });

      const error = await rejection(api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' }));

      assert.equal(error.failure, 'transient');
      assert.equal(error.statusCode, 503);
      assert.equal(scope.pendingMocks().length, 1, 'the SDK retried the request');
    });

    it("fails as transient when Helo can't be reached", async function () {
      const { api } = setup();
      nock(BASE_URL)
        .post('/send/broadcast')
        .replyWithError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));

      const error = await rejection(api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' }));

      assert.equal(error.failure, 'transient');
      assert.equal(error.context, 'Helo Error without a response');
      assert.equal(error.providerCode, 'ECONNREFUSED');
    });

    it('refuses a body over 45 MB without sending it', async function () {
      const { api } = setup();
      const scope = nock(BASE_URL).post('/send/broadcast').reply(200, {});

      const error = await rejection(
        api.sendBroadcast(
          { ...BROADCAST, template: { html: 'x'.repeat(MAXIMUM_BODY_BYTES) } },
          { idempotencyKey: 'batch-1' },
        ),
      );

      assert.equal(error.failure, 'permanent');
      assert.equal(error.providerCode, 'request_too_large');
      assert.match(error.message, /at most 45 MB/);
      assert.equal(scope.isDone(), false);
    });

    it('fails permanently while Helo is not configured', async function () {
      const { api } = setup(null);

      const error = await rejection(api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' }));

      assert.equal(error.failure, 'permanent');
      assert.equal(error.message, 'Helo is not configured');
      assert.equal(api.isConfigured(), false);
    });

    it('reads the config again for each request', async function () {
      const { api, setConfig } = setup();
      nock(BASE_URL)
        .post('/send/broadcast')
        .reply(200, { status: 'accepted', broadcastId: 'broadcast-1' });
      nock('https://other.example', { reqheaders: { authorization: 'Bearer other-key' } })
        .post('/send/broadcast')
        .reply(200, { status: 'accepted', broadcastId: 'broadcast-2' });

      await api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-1' });
      setConfig({ ...CONFIG, apiKey: 'other-key', baseUrl: 'https://other.example' });
      const accepted = await api.sendBroadcast(BROADCAST, { idempotencyKey: 'batch-2' });

      assert.equal(accepted.id, 'broadcast-2');
    });
  });

  describe('sendMessage', function () {
    it('sends a broadcast message and returns its id', async function () {
      const { api } = setup();
      nock(BASE_URL, {
        reqheaders: { 'x-helo-channel-id': 'channel-1', 'x-helo-idempotency-key': 'message-1' },
      })
        .post('/send/broadcast/message')
        .reply(200, {
          status: 'accepted',
          messageId: 'message-id-1',
          suppressions: [],
        });

      const accepted = await api.sendMessage('broadcast', MESSAGE, { idempotencyKey: 'message-1' });

      assert.deepEqual(accepted, { id: 'message-id-1', delayed: false });
    });

    it('sends transactional mail to its own endpoint', async function () {
      const { api } = setup();
      nock(BASE_URL)
        .post('/send/transactional')
        .reply(200, { status: 'delayed', messageId: 'message-id-1' });

      const accepted = await api.sendMessage('transactional', MESSAGE, {
        idempotencyKey: 'gift-1',
      });

      assert.deepEqual(accepted, { id: 'message-id-1', delayed: true });
    });

    it("gives Helo's code when it refuses a message, and leaves a suppressed recipient to the caller", async function () {
      const { api, logging } = setup();
      nock(BASE_URL).post('/send/broadcast/message').reply(
        422,
        {
          status: 422,
          code: 'recipients_suppressed',
          detail: 'All recipients are suppressed.',
          requestId: 'request-1',
        },
        { 'content-type': 'application/problem+json' },
      );

      const error = await rejection(
        api.sendMessage('broadcast', MESSAGE, { idempotencyKey: 'message-1' }),
      );

      assert.equal(error.failure, 'permanent');
      assert.equal(error.statusCode, 422);
      assert.equal(error.providerCode, 'recipients_suppressed');
      assert.equal(error.recipientSuppressed, true);
      sinon.assert.notCalled(logging.error);
    });

    it('logs any other refusal', async function () {
      const { api, logging } = setup();
      nock(BASE_URL)
        .post('/send/transactional')
        .reply(422, { status: 422, code: 'domain_unverified', detail: 'Unverified' });

      const error = await rejection(api.sendMessage('transactional', MESSAGE, {}));

      assert.equal(error.recipientSuppressed, false);
      sinon.assert.calledOnce(logging.error);
    });
  });

  describe('request', function () {
    it('times the request under the metric it names', async function () {
      const { api, metrics } = setup();
      nock(BASE_URL)
        .get('/activity/events')
        .query({ channelId: 'channel-1' })
        .reply(200, { results: [], totalCount: 0 });

      const page = await api.request('email-provider-get-events', (helo, config) =>
        helo.activity.listEvents({ channelId: config.channelId ?? undefined }),
      );

      assert.deepEqual(page, { results: [], totalCount: 0 });
      sinon.assert.calledOnceWithMatch(metrics.metric, 'email-provider-get-events', {
        statusCode: 200,
        provider: 'helo',
      });
    });

    it('lets the SDK retry a read, and times it once', async function () {
      const { api, metrics } = setup();
      nock(BASE_URL)
        .get('/activity/events')
        .query(true)
        .reply(503, {}, { 'Retry-After': '0' })
        .get('/activity/events')
        .query(true)
        .reply(200, { results: [], totalCount: 0 });

      const page = await api.request('email-provider-get-events', (helo) =>
        helo.activity.listEvents({}),
      );

      assert.deepEqual(page, { results: [], totalCount: 0 });
      sinon.assert.calledOnceWithMatch(metrics.metric, 'email-provider-get-events', {
        statusCode: 200,
      });
    });

    it('records no metric when given none', async function () {
      const { api, metrics } = setup();
      nock(BASE_URL).post('/suppressions/remove').reply(200, {});

      await api.request(null, (helo, config) =>
        helo.suppressions.remove({
          channelId: config.channelId as string,
          mailType: 'broadcast',
          emails: ['member@example.com'],
        } as Parameters<typeof helo.suppressions.remove>[0]),
      );

      sinon.assert.notCalled(metrics.metric);
    });
  });

  describe('heloProviderError', function () {
    it("doesn't know the outcome of a request that timed out", function () {
      const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      const error = heloProviderError(
        new ApiError('Request timed out after 0s', null, null, null, timeout),
      );

      assert.equal(error.failure, 'outcome-unknown');
      assert.equal(error.providerCode, 'ETIMEDOUT');
      assert.equal(error.message, 'Helo did not answer in time');
    });

    it("doesn't know the outcome of an error that isn't Helo's", function () {
      const error = heloProviderError(new TypeError('boom'));

      assert.equal(error.failure, 'outcome-unknown');
      assert.equal(error.message, 'boom');
    });
  });
});
