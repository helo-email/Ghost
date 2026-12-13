import assert from 'node:assert/strict';
import createKnex, { type Knex } from 'knex';
import { SendingStatusService } from '../../../../../core/server/services/email-service/sending-status-service';

describe('SendingStatusService', function () {
  let knex: Knex;
  let service: SendingStatusService;
  let batchCount: number;
  let aggregateCountsAsStrings: boolean;
  let activeProvider: 'mailgun' | 'helo';

  beforeEach(async function () {
    aggregateCountsAsStrings = false;
    knex = createKnex({
      client: 'better-sqlite3',
      connection: {
        filename: ':memory:',
      },
      useNullAsDefault: true,
      postProcessResponse(result) {
        if (!aggregateCountsAsStrings || !Array.isArray(result)) {
          return result;
        }

        return result.map((row) => {
          if (row && typeof row === 'object') {
            for (const key of ['recipient_count', 'accounted_recipient_count']) {
              const value = Reflect.get(row, key);
              if (typeof value === 'number') {
                Reflect.set(row, key, String(value));
              }
            }
          }
          return row;
        });
      },
    });

    await knex.schema.createTable('emails', (table) => {
      table.string('id').primary();
      table.string('status').notNullable();
      table.integer('email_count').notNullable();
      table.integer('preflight_email_count').nullable();
      table.dateTime('prepared_at').nullable();
      table.dateTime('updated_at').nullable();
    });
    await knex.schema.createTable('email_batches', (table) => {
      table.string('id').primary();
      table.string('email_id').notNullable();
      table.string('status').notNullable();
      table.dateTime('created_at').notNullable();
      table.dateTime('updated_at').notNullable();
      table.integer('recipient_count').nullable();
      table.integer('submitted_count').nullable();
      table.integer('submission_excluded_count').nullable();
      table.string('email_provider').nullable();
    });
    await knex.schema.createTable('email_recipients', (table) => {
      table.string('id').primary();
      table.string('email_id').notNullable();
      table.string('batch_id').notNullable();
    });

    activeProvider = 'mailgun';
    service = new SendingStatusService({ knex, getActiveProvider: () => activeProvider });
    batchCount = 0;
  });

  afterEach(async function () {
    await knex.destroy();
  });

  async function addEmail({
    status,
    emailCount,
    updatedAt = '2026-09-02 11:59:59',
    preparedAt = null,
  }: {
    status: string;
    emailCount: number;
    updatedAt?: string;
    preparedAt?: string | null;
  }) {
    await knex('emails').insert({
      id: 'email-id',
      status,
      email_count: emailCount,
      prepared_at: preparedAt,
      updated_at: updatedAt,
    });
  }

  async function addBatch({
    status,
    createdAt,
    updatedAt = createdAt,
    recipientCount = 10,
    emailProvider = null,
  }: {
    status: string;
    createdAt: string;
    updatedAt?: string;
    recipientCount?: number;
    emailProvider?: 'mailgun' | 'helo' | null;
  }) {
    batchCount += 1;
    const id = `batch-${batchCount}`;
    await knex('email_batches').insert({
      id,
      email_id: 'email-id',
      status,
      created_at: createdAt,
      updated_at: updatedAt,
      email_provider: emailProvider,
    });
    if (recipientCount === 0) {
      return;
    }
    await knex('email_recipients').insert(
      Array.from({ length: recipientCount }, (_, index) => ({
        id: `${id}-recipient-${index}`,
        email_id: 'email-id',
        batch_id: id,
      })),
    );
  }

  it('derives retry eligibility from current batches on every read', async function () {
    await addEmail({ status: 'failed', emailCount: 20 });
    await addBatch({ status: 'failed', createdAt: '2026-09-02 12:00:00' });
    await addBatch({ status: 'submitted', createdAt: '2026-09-02 12:00:00' });
    const ordinaryFailure = await service.statusFor('email-id');
    assert.equal(ordinaryFailure?.sending.status, 'failed');
    assert.equal(Reflect.get(ordinaryFailure!.sending, 'retryable'), true);

    await knex('email_batches').where('id', 'batch-1').update({ status: 'submitting' });
    const unknownOutcome = await service.statusFor('email-id');
    assert.equal(Reflect.get(unknownOutcome!.sending, 'retryable'), false);
  });

  describe('after a switch of email provider', function () {
    const preparedAt = '2026-09-02 11:59:00';

    async function retryable() {
      const status = await service.statusFor('email-id');
      return Reflect.get(status!.sending, 'retryable');
    }

    it("blocks a retry of a prepared email whose unsent batches are another provider's", async function () {
      await addEmail({ status: 'failed', emailCount: 20, preparedAt });
      await addBatch({ status: 'failed', createdAt: '2026-09-02 12:00:00' });
      await addBatch({
        status: 'submitted',
        createdAt: '2026-09-02 12:00:00',
        emailProvider: 'mailgun',
      });
      activeProvider = 'helo';

      assert.equal(await retryable(), false);
      assert.deepEqual(await service.retryEligibilityFor('email-id'), {
        blockedBy: 'provider-unavailable',
        provider: 'mailgun',
      });

      activeProvider = 'mailgun';
      assert.equal(await retryable(), true);
      assert.equal(await service.retryEligibilityFor('email-id'), 'retryable');
    });

    it('allows a retry once only batches sent by another provider remain', async function () {
      await addEmail({ status: 'failed', emailCount: 20, preparedAt });
      await addBatch({
        status: 'submitted',
        createdAt: '2026-09-02 12:00:00',
        emailProvider: 'mailgun',
      });
      await addBatch({
        status: 'pending',
        createdAt: '2026-09-02 12:00:00',
        emailProvider: 'helo',
      });
      activeProvider = 'helo';

      assert.equal(await retryable(), true);
      assert.equal(await service.retryEligibilityFor('email-id'), 'retryable');
    });

    it('allows a retry of an unprepared email, which is prepared again for the active provider', async function () {
      await addEmail({ status: 'failed', emailCount: 20 });
      await addBatch({ status: 'pending', createdAt: '2026-09-02 12:00:00' });
      activeProvider = 'helo';

      assert.equal(await retryable(), true);
      assert.equal(await service.retryEligibilityFor('email-id'), 'retryable');
    });

    it('reports an unknown outcome before an unavailable provider', async function () {
      await addEmail({ status: 'failed', emailCount: 20, preparedAt });
      await addBatch({ status: 'submitting', createdAt: '2026-09-02 12:00:00' });
      await addBatch({ status: 'failed', createdAt: '2026-09-02 12:00:00' });
      activeProvider = 'helo';

      assert.equal(await service.retryEligibilityFor('email-id'), 'unknown-outcome');
    });
  });

  it('answers retry eligibility with the same decision as the status read', async function () {
    assert.equal(await service.retryEligibilityFor('missing-email'), 'not-failed');

    await addEmail({ status: 'submitting', emailCount: 20 });
    await addBatch({ status: 'failed', createdAt: '2026-09-02 12:00:00' });
    assert.equal(await service.retryEligibilityFor('email-id'), 'not-failed');

    await knex('emails').where('id', 'email-id').update({ status: 'failed' });
    assert.equal(await service.retryEligibilityFor('email-id'), 'retryable');

    await knex('email_batches').where('id', 'batch-1').update({ status: 'submitting' });
    assert.equal(await service.retryEligibilityFor('email-id'), 'unknown-outcome');
  });

  it('returns null when the email does not exist', async function () {
    assert.equal(await service.statusFor('missing-email'), null);
  });

  it('reads accounted progress and historical submission fallbacks without scanning recipients', async function () {
    await addEmail({ status: 'submitting', emailCount: 35, updatedAt: '2026-09-02 12:01:00' });
    await knex('emails').update({ preflight_email_count: 40 });
    await addBatch({
      status: 'submitted',
      createdAt: '2026-09-02 12:00:00',
      updatedAt: '2026-09-02 12:01:10',
    });
    await addBatch({
      status: 'submitted',
      createdAt: '2026-09-02 12:00:10',
      updatedAt: '2026-09-02 12:01:20',
    });
    // Three distinct completions provide the two measured intervals required for an ETA.
    await addBatch({
      status: 'submitted',
      createdAt: '2026-09-02 12:00:20',
      updatedAt: '2026-09-02 12:01:30',
    });
    await addBatch({ status: 'pending', createdAt: '2026-09-02 12:00:30', recipientCount: 5 });
    await knex('email_batches')
      .whereIn('id', ['batch-1', 'batch-2', 'batch-3'])
      .update({ recipient_count: 10 });
    await knex('email_batches')
      .where('id', 'batch-1')
      .update({ submitted_count: 7, submission_excluded_count: 3 });
    await knex('email_batches').where('id', 'batch-4').update({ recipient_count: 5 });
    aggregateCountsAsStrings = true;
    const queries: string[] = [];
    knex.on('query', ({ sql }: { sql: string }) => queries.push(sql));
    assert.deepEqual((await service.statusFor('email-id'))?.sending, {
      status: 'submitting',
      progress: { completed: 30, total: 35, estimatedSecondsRemaining: 5 },
    });
    assert.ok(queries.every((sql) => !sql.includes('email_recipients')));
    assert.equal(
      (await knex('email_batches').where('id', 'batch-2').first()).submitted_count,
      null,
    );
  });

  for (const { status, recipientCount, emailCount, total } of [
    { status: 'failed', recipientCount: null, emailCount: 4, total: 4 },
    { status: 'submitting', recipientCount: null, emailCount: 4, total: 4 },
    { status: 'failed', recipientCount: null, emailCount: 2, total: 3 },
    { status: 'failed', recipientCount: 0, emailCount: 4, total: 3 },
  ]) {
    it(`preserves progress totals with ${status} email, batch count ${recipientCount}, and email count ${emailCount}`, async function () {
      await addEmail({ status, emailCount });
      await knex('emails').update({ preflight_email_count: emailCount });
      await addBatch({ status: 'submitted', createdAt: '2026-09-02 12:00:00', recipientCount: 3 });
      await knex('email_batches').where('id', 'batch-1').update({
        recipient_count: 3,
        submitted_count: 3,
        submission_excluded_count: 0,
      });
      await addBatch({ status: 'failed', createdAt: '2026-09-02 12:00:10', recipientCount: 0 });
      await knex('email_batches')
        .where('id', 'batch-2')
        .update({ recipient_count: recipientCount });
      const queries: string[] = [];
      knex.on('query', ({ sql }: { sql: string }) => queries.push(sql));

      const result = await service.statusFor('email-id');
      assert.equal(result?.sending.status, status);
      assert.deepEqual(result?.sending.progress, {
        completed: 3,
        total,
        estimatedSecondsRemaining: null,
      });
      assert.ok(queries.every((sql) => !sql.includes('email_recipients')));
    });
  }

  for (const missingField of ['submitted_count', 'submission_excluded_count']) {
    it(`does not credit a submitted batch with missing ${missingField}`, async function () {
      await addEmail({ status: 'failed', emailCount: 10 });
      await knex('emails').update({ preflight_email_count: 10 });
      await addBatch({ status: 'submitted', createdAt: '2026-09-02 12:00:00' });
      await knex('email_batches').update({
        recipient_count: 10,
        submitted_count: 7,
        submission_excluded_count: 3,
        [missingField]: null,
      });
      const result = await service.statusFor('email-id');
      assert.equal(result?.sending.status, 'failed');
      assert.deepEqual(result?.sending.progress, {
        completed: 0,
        total: 10,
        estimatedSecondsRemaining: null,
      });
    });
  }

  it('rejects invalid stored email statuses when reading retry eligibility', async function () {
    await addEmail({ status: 'failed', emailCount: 20 });
    await knex('emails').where('id', 'email-id').update({ status: 'invalid' });

    await assert.rejects(service.retryEligibilityFor('email-id'), { name: 'ZodError' });
  });

  it('derives the sending status of an unsubmitted email from its batches and their recipient counts', async function () {
    await addEmail({ status: 'submitting', emailCount: 50, updatedAt: '2026-09-02 12:01:00' });
    await addBatch({
      status: 'submitted',
      createdAt: '2026-09-02 12:00:00',
      updatedAt: '2026-09-02 12:01:10',
    });
    await addBatch({
      status: 'submitted',
      createdAt: '2026-09-02 12:00:10',
      updatedAt: '2026-09-02 12:01:20',
    });
    await addBatch({ status: 'pending', createdAt: '2026-09-02 12:00:20', recipientCount: 5 });

    assert.deepEqual(await service.statusFor('email-id'), {
      id: 'email-id',
      sending: {
        status: 'submitting',
        progress: { completed: 20, total: 25, estimatedSecondsRemaining: null },
      },
    });
  });

  it('derives a submitted send from the stored email count without reading its batches', async function () {
    await addEmail({ status: 'submitted', emailCount: 10 });

    assert.deepEqual(await service.statusFor('email-id'), {
      id: 'email-id',
      sending: {
        status: 'submitted',
        progress: { completed: 10, total: 10, estimatedSecondsRemaining: 0 },
      },
    });
  });

  it('accepts aggregate counts returned as decimal strings', async function () {
    await addEmail({ status: 'submitting', emailCount: 10 });
    await addBatch({ status: 'pending', createdAt: '2026-09-02 12:00:00' });
    aggregateCountsAsStrings = true;

    assert.deepEqual(await service.statusFor('email-id'), {
      id: 'email-id',
      sending: {
        status: 'preparing',
        progress: { completed: 10, total: 10, estimatedSecondsRemaining: 0 },
      },
    });
  });
});
