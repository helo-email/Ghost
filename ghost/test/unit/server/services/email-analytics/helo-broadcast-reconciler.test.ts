import assert from 'node:assert/strict';
import sinon from 'sinon';
import createKnex, { type Knex } from 'knex';
import { toDatabaseDate } from '#support/database';
import type {
  BatchOutcome,
  BatchRecipientFailure,
} from '../../../../../core/server/lib/email-providers/batch-outcomes';
import { HeloBroadcastReconciler } from '../../../../../core/server/services/email-analytics/helo-broadcast-reconciler';
import { createLoggingFake } from '../../../../utils/logging-utils';

const NOW = new Date('2026-12-13T12:00:00.000Z');
const ACCEPTED_AT = new Date('2026-12-13T09:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;

const failure = (recipientEmail: string, suppressed = false): BatchRecipientFailure => ({
  id: `broadcast:${recipientEmail}`,
  recipientEmail,
  suppressed,
  error: { code: 550, message: 'Failed', enhancedCode: null },
});

describe('HeloBroadcastReconciler', function () {
  let knex: Knex;
  let readOutcome: sinon.SinonStub<[string], Promise<BatchOutcome>>;
  let eventProcessor: { processBatch: sinon.SinonStub; aggregate: sinon.SinonStub };
  let logging: ReturnType<typeof createLoggingFake>;
  let hasHelo: boolean;
  let reconciler: HeloBroadcastReconciler;

  beforeEach(async function () {
    knex = createKnex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await knex.schema.createTable('email_batches', (table) => {
      table.string('id').primary();
      table.string('email_id').notNullable();
      table.string('status').notNullable();
      table.string('email_provider').nullable();
      table.string('helo_broadcast_id').nullable();
      table.dateTime('helo_reconciled_at').nullable();
      table.dateTime('updated_at').notNullable();
    });
    readOutcome = sinon.stub();
    eventProcessor = {
      processBatch: sinon.stub().resolves(),
      aggregate: sinon.stub().resolves(null),
    };
    logging = createLoggingFake();
    hasHelo = true;
    reconciler = new HeloBroadcastReconciler({
      knex,
      getBatchOutcomes: () => (hasHelo ? { readOutcome } : null),
      eventProcessor,
      logging,
      now: () => NOW,
    });
  });

  afterEach(async function () {
    await knex.destroy();
    sinon.restore();
  });

  async function addBatch(
    id: string,
    {
      submittedHoursAgo = 1,
      ...attributes
    }: { submittedHoursAgo?: number } & Record<string, unknown> = {},
  ) {
    await knex('email_batches').insert({
      id,
      email_id: `email-${id}`,
      status: 'submitted',
      email_provider: 'helo',
      helo_broadcast_id: `broadcast-${id}`,
      helo_reconciled_at: null,
      updated_at: toDatabaseDate(new Date(NOW.getTime() - submittedHoursAgo * HOUR_MS)),
      ...attributes,
    });
  }

  async function reconciledAt(id: string) {
    const row = await knex('email_batches').where('id', id).first('helo_reconciled_at');
    return row.helo_reconciled_at;
  }

  it('records the failures of a finished broadcast for its email, then marks the batch', async function () {
    await addBatch('batch');
    readOutcome.resolves({
      status: 'finished',
      acceptedAt: ACCEPTED_AT,
      failures: [failure('invalid@example.com'), failure('suppressed@example.com', true)],
      unattributedFailureCount: 0,
    });

    await reconciler.reconcile();

    sinon.assert.calledOnceWithExactly(readOutcome, 'broadcast-batch');
    sinon.assert.calledOnce(eventProcessor.processBatch);
    const [events] = eventProcessor.processBatch.firstCall.args;
    assert.deepEqual(events, [
      {
        id: 'broadcast:invalid@example.com',
        type: 'failed',
        severity: 'permanent',
        recipientEmail: 'invalid@example.com',
        emailId: 'email-batch',
        providerId: null,
        timestamp: ACCEPTED_AT,
        error: { code: 550, message: 'Failed', enhancedCode: null },
        suppressed: false,
      },
      {
        id: 'broadcast:suppressed@example.com',
        type: 'failed',
        severity: 'permanent',
        recipientEmail: 'suppressed@example.com',
        emailId: 'email-batch',
        providerId: null,
        timestamp: ACCEPTED_AT,
        error: { code: 550, message: 'Failed', enhancedCode: null },
        suppressed: true,
      },
    ]);
    sinon.assert.calledOnceWithMatch(eventProcessor.aggregate, {
      includeOpenedEvents: false,
      isFinal: true,
    });
    assert.ok(await reconciledAt('batch'));

    await reconciler.reconcile();
    sinon.assert.calledOnce(readOutcome);
  });

  it('marks a finished broadcast without failures, without processing anything', async function () {
    await addBatch('batch');
    readOutcome.resolves({
      status: 'finished',
      acceptedAt: ACCEPTED_AT,
      failures: [],
      unattributedFailureCount: 2,
    });

    await reconciler.reconcile();

    sinon.assert.notCalled(eventProcessor.processBatch);
    assert.ok(await reconciledAt('batch'));
    sinon.assert.calledOnceWithMatch(logging.warn, /reported 2 failures without their recipients/);
  });

  it('reads only submitted Helo batches with a broadcast that are unreconciled', async function () {
    await addBatch('mailgun', { email_provider: 'mailgun' });
    await addBatch('unrecorded', { email_provider: null });
    await addBatch('failed', { status: 'failed' });
    await addBatch('no-broadcast', { helo_broadcast_id: null });
    await addBatch('reconciled', { helo_reconciled_at: toDatabaseDate(NOW) });
    await addBatch('due');
    readOutcome.resolves({ status: 'unfinished' });

    await reconciler.reconcile();

    sinon.assert.calledOnceWithExactly(readOutcome, 'broadcast-due');
  });

  it('keeps waiting for an unfinished broadcast for a week', async function () {
    await addBatch('recent', { submittedHoursAgo: 7 * 24 - 1 });
    await addBatch('stale', { submittedHoursAgo: 7 * 24 + 1 });
    readOutcome.resolves({ status: 'unfinished' });

    await reconciler.reconcile();

    assert.equal(await reconciledAt('recent'), null);
    assert.ok(await reconciledAt('stale'));
    sinon.assert.calledOnceWithMatch(
      logging.error,
      /Gave up reconciling email batch stale with Helo broadcast broadcast-stale/,
    );
    sinon.assert.notCalled(eventProcessor.processBatch);
  });

  it('keeps retrying a broadcast Helo has no record of for a day', async function () {
    await addBatch('recent', { submittedHoursAgo: 23 });
    await addBatch('stale', { submittedHoursAgo: 25 });
    readOutcome.resolves({ status: 'not-found' });

    await reconciler.reconcile();

    assert.equal(await reconciledAt('recent'), null);
    assert.ok(await reconciledAt('stale'));
    sinon.assert.calledOnceWithMatch(logging.error, /a day after it was sent/);
  });

  it('leaves a batch to the next tick when reading it fails, and goes on to the rest', async function () {
    await addBatch('first', { submittedHoursAgo: 2 });
    await addBatch('second', { submittedHoursAgo: 1 });
    const error = new Error('Helo unavailable');
    readOutcome.withArgs('broadcast-first').rejects(error);
    readOutcome.withArgs('broadcast-second').resolves({
      status: 'finished',
      acceptedAt: ACCEPTED_AT,
      failures: [],
      unattributedFailureCount: 0,
    });

    await reconciler.reconcile();

    assert.equal(await reconciledAt('first'), null);
    assert.ok(await reconciledAt('second'));
    sinon.assert.calledWithExactly(
      logging.error,
      error,
      '[EmailAnalytics] Could not reconcile email batch first with Helo broadcast broadcast-first',
    );
  });

  it('leaves a batch unreconciled when storing its failures fails', async function () {
    await addBatch('batch');
    readOutcome.resolves({
      status: 'finished',
      acceptedAt: ACCEPTED_AT,
      failures: [failure('invalid@example.com')],
      unattributedFailureCount: 0,
    });
    eventProcessor.processBatch.rejects(new Error('Database unavailable'));

    await reconciler.reconcile();

    assert.equal(await reconciledAt('batch'), null);
  });

  it('does nothing without a Helo provider', async function () {
    await addBatch('batch');
    hasHelo = false;

    await reconciler.reconcile();

    sinon.assert.notCalled(readOutcome);
  });

  it('skips a tick that overlaps a running one', async function () {
    await addBatch('batch');
    const outcome = Promise.withResolvers<BatchOutcome>();
    readOutcome.returns(outcome.promise);

    const first = reconciler.reconcile();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    await reconciler.reconcile();
    outcome.resolve({ status: 'unfinished' });
    await first;

    sinon.assert.calledOnce(readOutcome);
  });

  it('stops before its next batch when shutdown begins, and resumes after a restart', async function () {
    await addBatch('first', { submittedHoursAgo: 2 });
    await addBatch('second', { submittedHoursAgo: 1 });
    readOutcome.callsFake(async () => {
      reconciler.onPreStop();
      return { status: 'unfinished' };
    });

    await reconciler.reconcile();
    sinon.assert.calledOnceWithExactly(readOutcome, 'broadcast-first');

    reconciler.onStart();
    readOutcome.resetHistory();
    readOutcome.callsFake(async () => ({ status: 'unfinished' }));
    await reconciler.reconcile();
    sinon.assert.calledTwice(readOutcome);
  });
});
