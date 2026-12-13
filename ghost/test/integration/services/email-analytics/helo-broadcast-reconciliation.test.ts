import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import nock from 'nock';
import { vi } from 'vitest';
import type { Knex } from 'knex';
import { createHeloApi } from '../../../../core/server/lib/email-providers/helo/helo-api';
import { createHeloBatchOutcomes } from '../../../../core/server/lib/email-providers/helo/helo-batch-outcomes';
import { HeloBroadcastReconciler } from '../../../../core/server/services/email-analytics/helo-broadcast-reconciler';
import { Queries } from '../../../../core/server/services/email-analytics/lib/queries';
import { createLoggingFake } from '../../../utils/logging-utils';

const { agentProvider, fixtureManager, configUtils } = require('../../../utils/e2e-framework');
const { knex }: { knex: Knex } = require('../../../utils');
const DomainEvents = require('@tryghost/domain-events');
// @ts-expect-error This module lacks type definitions.
import { NewsletterEmailAnalyticsBatchProcessor } from '../../../../core/server/services/email-analytics/newsletter-email-analytics-batch-processor';
// @ts-expect-error This module lacks type definitions.
import NewsletterEmailEventStorage from '../../../../core/server/services/email-service/newsletter-email-event-storage';
// @ts-expect-error This module lacks type definitions.
import EmailEventProcessor from '../../../../core/server/services/email-service/email-event-processor';

const HELO_API = 'https://api.helo.test';
const ACCEPTED_AT = new Date('2026-12-13T06:00:00.000Z');
const SUPPRESSED_MESSAGE =
  "Helo didn't send to this address because it is on the channel's suppression list";

type Recipient = { id: string; member_id: string; member_email: string; failed_at: Date | null };

describe('Helo broadcast reconciliation', function () {
  let batch: { id: string; email_id: string };
  let broadcastId: string;
  let invalid: Recipient;
  let suppressed: Recipient;
  let reconciler: HeloBroadcastReconciler;

  beforeAll(async function () {
    await agentProvider.getAdminAPIAgent();
    await fixtureManager.init('newsletters', 'members:newsletters', 'members:emails');

    // Built as the email analytics root builds it, after boot, which subscribed the suppression
    // list to bounce events
    const models = require('../../../../core/server/models');
    const membersService = require('../../../../core/server/services/members');
    const emailSuppressionList = require('../../../../core/server/services/email-suppression-list');
    const config = configUtils.config;
    const eventProcessor = new NewsletterEmailAnalyticsBatchProcessor({
      config,
      emailEventProcessor: new EmailEventProcessor({
        domainEvents: DomainEvents,
        db: { knex },
        eventStorage: new NewsletterEmailEventStorage({
          config,
          db: { knex },
          membersRepository: membersService.api.members,
          models,
          emailSuppressionList,
          prometheusClient: null,
        }),
        prometheusClient: null,
      }),
      prometheusClient: null,
      queries: new Queries(knex),
    });
    const api = createHeloApi({
      getConfig: () => ({ apiKey: 'helo-test-key', channelId: null, baseUrl: HELO_API, tag: null }),
      userAgent: 'Ghost/test',
      logging: createLoggingFake(),
      metrics: { metric: async () => null },
    });
    reconciler = new HeloBroadcastReconciler({
      knex,
      getBatchOutcomes: () => createHeloBatchOutcomes({ api }),
      eventProcessor,
      logging: createLoggingFake(),
    });
  });

  beforeEach(async function () {
    batch = fixtureManager.get('email_batches', 0);
    broadcastId = crypto.randomUUID();
    await knex('email_batches')
      .where('id', batch.id)
      .update({ email_provider: 'helo', helo_broadcast_id: broadcastId, helo_reconciled_at: null });
    const recipients: Recipient[] = await knex('email_recipients')
      .where('batch_id', batch.id)
      .whereNull('failed_at')
      .orderBy('member_email');
    [invalid, suppressed] = recipients;
  });

  afterEach(async function () {
    nock.cleanAll();
    await knex('email_recipient_failures').where('email_id', batch.email_id).del();
    await knex('email_recipients')
      .whereIn('id', [invalid.id, suppressed.id])
      .update({ failed_at: null });
    await knex('suppressions').whereIn('email', [suppressed.member_email]).del();
    await knex('members').where('id', suppressed.member_id).update({ email_disabled: false });
    await knex('email_batches')
      .where('id', batch.id)
      .update({ email_provider: null, helo_broadcast_id: null, helo_reconciled_at: null });
  });

  function heloReports({ status = 'completed' }: { status?: string } = {}) {
    const scope = nock(HELO_API);
    scope.get(`/broadcasts/${broadcastId}`).reply(200, {
      id: broadcastId,
      createdAt: ACCEPTED_AT.toISOString(),
      status,
      subject: 'A newsletter',
      completion: '100%',
      messages: 6,
      failed: 2,
      suppressed: 1,
    });
    // Helo lists the suppressed recipient in both, as recipients_suppressed in /failures
    scope
      .get(`/broadcasts/${broadcastId}/failures`)
      .query(true)
      .reply(200, {
        totalCount: 2,
        results: [
          {
            recipients: { to: [{ email: invalid.member_email }] },
            messageIndex: 0,
            errorCode: 'invalid_recipient',
            errorMessage: 'The address is invalid',
          },
          {
            recipients: { to: [{ email: suppressed.member_email }] },
            messageIndex: 1,
            errorCode: 'recipients_suppressed',
            errorMessage: 'All recipients are suppressed',
          },
        ],
      });
    scope
      .get(`/broadcasts/${broadcastId}/suppressions`)
      .query(true)
      .reply(200, { totalCount: 1, results: [suppressed.member_email] });
    return scope;
  }

  it("records a finished broadcast's failures and suppressions as Mailgun's failure events are recorded", async function () {
    const scope = heloReports();

    await reconciler.reconcile();

    assert.ok(scope.isDone());
    const failures = await knex('email_recipient_failures')
      .where('email_id', batch.email_id)
      .orderBy('email_recipient_id');
    assert.deepEqual(
      failures
        .map(({ email_recipient_id, severity, code, message, event_id }) => ({
          email_recipient_id,
          severity,
          code,
          message,
          event_id,
        }))
        .sort((a, b) => a.email_recipient_id.localeCompare(b.email_recipient_id)),
      [
        {
          email_recipient_id: invalid.id,
          severity: 'permanent',
          code: 550,
          message: 'invalid_recipient: The address is invalid',
          event_id: `${broadcastId}:failure:0:${invalid.member_email}`,
        },
        {
          email_recipient_id: suppressed.id,
          severity: 'permanent',
          code: 550,
          message: SUPPRESSED_MESSAGE,
          event_id: `${broadcastId}:suppressed:${suppressed.member_email}`,
        },
      ].sort((a, b) => a.email_recipient_id.localeCompare(b.email_recipient_id)),
    );
    for (const recipient of [invalid, suppressed]) {
      const row = await knex('email_recipients').where('id', recipient.id).first('failed_at');
      assert.equal(new Date(row.failed_at).getTime(), ACCEPTED_AT.getTime());
    }
    const { failed_count: emailFailedCount } = await knex('emails')
      .where('id', batch.email_id)
      .first('failed_count');
    const [{ failedCount }] = await knex('email_recipients')
      .where('email_id', batch.email_id)
      .whereNotNull('failed_at')
      .count('id as failedCount');
    assert.equal(emailFailedCount, Number(failedCount));

    // Only the suppressed address is suppressed locally; one invalid bounce isn't enough
    await vi.waitFor(async () => {
      const suppressions = await knex('suppressions').whereIn('email', [
        invalid.member_email,
        suppressed.member_email,
      ]);
      assert.deepEqual(
        suppressions.map(({ email, reason }) => ({ email, reason })),
        [{ email: suppressed.member_email, reason: 'bounce' }],
      );
    });

    const reconciledBatch = await knex('email_batches').where('id', batch.id).first();
    assert.ok(reconciledBatch.helo_reconciled_at);
  });

  it('waits for an unfinished broadcast without recording anything', async function () {
    nock(HELO_API).get(`/broadcasts/${broadcastId}`).reply(200, {
      id: broadcastId,
      createdAt: ACCEPTED_AT.toISOString(),
      status: 'processing',
      subject: 'A newsletter',
      completion: '40%',
      messages: 6,
      failed: 0,
      suppressed: 0,
    });

    await reconciler.reconcile();

    assert.equal(
      (await knex('email_recipient_failures').where('email_id', batch.email_id)).length,
      0,
    );
    const unreconciled = await knex('email_batches').where('id', batch.id).first();
    assert.equal(unreconciled.helo_reconciled_at, null);
  });
});
