import assert from 'node:assert/strict';
import nock from 'nock';
import { createHeloApi } from '../../../../../../core/server/lib/email-providers/helo/helo-api';
import { createHeloBatchOutcomes } from '../../../../../../core/server/lib/email-providers/helo/helo-batch-outcomes';
import { EmailProviderError } from '../../../../../../core/server/lib/email-providers/errors';
import { HELO_API, HELO_CHANNEL_ID } from './helo-harness';

const BROADCAST_ID = '7d0c8c1e-0000-4000-8000-000000000001';
const ACCEPTED_AT = '2026-12-13T06:00:00.000Z';
const SUPPRESSED_MESSAGE =
  "Helo didn't send to this address because it is on the channel's suppression list";

type Failure = {
  recipients: { to: Array<{ email: string }> } | null;
  messageIndex: number;
  errorCode: string;
  errorMessage: string;
};

describe('Helo batch outcomes', function () {
  let loggedErrors: unknown[];
  let outcomes: ReturnType<typeof createHeloBatchOutcomes>;
  let scope: nock.Scope;

  beforeEach(function () {
    loggedErrors = [];
    const api = createHeloApi({
      getConfig: () => ({
        apiKey: 'helo-test-key',
        channelId: HELO_CHANNEL_ID,
        baseUrl: HELO_API,
        tag: null,
      }),
      userAgent: 'Ghost/test',
      logging: { error: (err: unknown) => loggedErrors.push(err) },
      metrics: { metric: async () => null },
    });
    outcomes = createHeloBatchOutcomes({ api });
    scope = nock(HELO_API);
  });

  afterEach(function () {
    nock.cleanAll();
  });

  const broadcast = (status: string) =>
    scope.get(`/broadcasts/${BROADCAST_ID}`).reply(200, {
      id: BROADCAST_ID,
      createdAt: ACCEPTED_AT,
      status,
      subject: 'A newsletter',
      completion: '100%',
      messages: 3,
      failed: 0,
      suppressed: 0,
    });

  /** Answers each page request from the list, as Helo pages it by offset */
  const listed = <T>(path: string, results: T[], pageSize: number) =>
    scope
      .get(`/broadcasts/${BROADCAST_ID}/${path}`)
      .query(true)
      .times(Math.max(1, Math.ceil(results.length / pageSize)))
      .reply((uri) => {
        const offset = Number(new URL(uri, HELO_API).searchParams.get('offset') ?? 0);
        return [
          200,
          { totalCount: results.length, results: results.slice(offset, offset + pageSize) },
        ];
      });

  const failure = (
    email: string,
    messageIndex: number,
    errorCode = 'invalid_recipient',
  ): Failure => ({
    recipients: { to: [{ email }] },
    messageIndex,
    errorCode,
    errorMessage: `Message ${messageIndex} failed`,
  });

  it('reports a broadcast Helo has no record of yet, without logging the 404', async function () {
    scope
      .get(`/broadcasts/${BROADCAST_ID}`)
      .reply(404, { code: 'not_found', message: 'Not found' });

    assert.deepEqual(await outcomes.readOutcome(BROADCAST_ID), { status: 'not-found' });
    assert.deepEqual(loggedErrors, []);
  });

  for (const status of ['accepted', 'processing']) {
    it(`waits for a broadcast that is ${status}`, async function () {
      broadcast(status);

      assert.deepEqual(await outcomes.readOutcome(BROADCAST_ID), { status: 'unfinished' });
    });
  }

  it("reads a finished broadcast's failures and suppressions, each recipient once", async function () {
    broadcast('completed');
    // Helo lists a suppressed recipient in both, as recipients_suppressed in /failures
    listed(
      'failures',
      [
        failure('invalid@example.com', 0),
        failure('suppressed@example.com', 1, 'recipients_suppressed'),
        failure('broken@example.com', 2, 'templating_error'),
      ],
      500,
    );
    listed('suppressions', ['suppressed@example.com'], 500);

    const outcome = await outcomes.readOutcome(BROADCAST_ID);

    assert.deepEqual(outcome, {
      status: 'finished',
      acceptedAt: new Date(ACCEPTED_AT),
      failures: [
        {
          id: `${BROADCAST_ID}:failure:0:invalid@example.com`,
          recipientEmail: 'invalid@example.com',
          suppressed: false,
          error: {
            code: 550,
            message: 'invalid_recipient: Message 0 failed',
            enhancedCode: null,
          },
        },
        {
          id: `${BROADCAST_ID}:failure:2:broken@example.com`,
          recipientEmail: 'broken@example.com',
          suppressed: false,
          error: {
            code: 550,
            message: 'templating_error: Message 2 failed',
            enhancedCode: null,
          },
        },
        {
          id: `${BROADCAST_ID}:suppressed:suppressed@example.com`,
          recipientEmail: 'suppressed@example.com',
          suppressed: true,
          error: { code: 550, message: SUPPRESSED_MESSAGE, enhancedCode: null },
        },
      ],
      unattributedFailureCount: 0,
    });
  });

  it('reads a cancelled broadcast as finished', async function () {
    broadcast('canceled');
    listed('failures', [], 500);
    listed('suppressions', [], 500);

    const outcome = await outcomes.readOutcome(BROADCAST_ID);

    assert.equal(outcome.status, 'finished');
  });

  it('reads every page of both lists', async function () {
    broadcast('completed');
    const failures = Array.from({ length: 501 }, (_, index) =>
      failure(`invalid-${index}@example.com`, index),
    );
    const suppressions = Array.from(
      { length: 502 },
      (_, index) => `suppressed-${index}@example.com`,
    );
    listed('failures', failures, 500);
    listed('suppressions', suppressions, 500);

    const outcome = await outcomes.readOutcome(BROADCAST_ID);

    assert.equal(outcome.status, 'finished');
    assert.equal(outcome.status === 'finished' && outcome.failures.length, 1003);
    assert.ok(scope.isDone());
  });

  it('counts failures Helo reports without their recipients, once it no longer holds the content', async function () {
    broadcast('completed');
    listed(
      'failures',
      [{ recipients: null, messageIndex: 0, errorCode: 'invalid_recipient', errorMessage: 'Bad' }],
      500,
    );
    listed('suppressions', [], 500);

    const outcome = await outcomes.readOutcome(BROADCAST_ID);

    assert.deepEqual(outcome, {
      status: 'finished',
      acceptedAt: new Date(ACCEPTED_AT),
      failures: [],
      unattributedFailureCount: 1,
    });
  });

  it('rejects, and logs, any other error reading the broadcast', async function () {
    scope.get(`/broadcasts/${BROADCAST_ID}`).reply(403, { code: 'forbidden', message: 'No' });

    await assert.rejects(
      outcomes.readOutcome(BROADCAST_ID),
      (err) => err instanceof EmailProviderError && err.statusCode === 403,
    );
    assert.equal(loggedErrors.length, 1);
  });
});
