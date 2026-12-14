import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import sinon from 'sinon';
import type { EmailProviderName } from '../../../core/server/lib/email-providers/provider';
import type {
  Delivery,
  FakeProviderApi,
  PublishedEvent,
} from '../../utils/email-provider-contract';
import { FAKE_HELO_CONFIG, fakeHeloApi } from '../../utils/email-provider-contract/fake-helo-api';
import {
  FAKE_MAILGUN_CONFIG,
  fakeMailgunApi,
} from '../../utils/email-provider-contract/fake-mailgun-api';
import {
  cleanupAutomationsFixture,
  setupAutomationsFixture,
} from '../../utils/automations-fixtures';
import configUtils from '../../utils/config-utils';
import { getAdapterManager } from '../../../core/legacy-registry/adapter-manager';
import { getSignedAdminToken } from '../../../core/server/adapters/scheduling/utils';

// Ghost's CommonJS boot and these share one instance of each service
const DomainEvents = require('@tryghost/domain-events');
const {
  agentProvider,
  fixtureManager,
  mockManager,
}: typeof import('../../utils/e2e-framework') = require('../../utils/e2e-framework');
const { createPublishedPostEmail, waitForEmailStatus } = require('../../utils/batch-email-utils');
const db = require('../../../core/server/data/db');
const models = require('../../../core/server/models');
const emailAnalytics = require('../../../core/server/services/email-analytics');
const membersService = require('../../../core/server/services/members');
const mailService = require('../../../core/server/lib/mail');
const {
  SendGiftDeliveryEvent,
} = require('../../../core/server/services/gifts/events/send-gift-delivery-event');

/**
 * Ghost's email journeys, run once per provider against that provider's fake API: a newsletter, an
 * automation email and a gift email are sent through Ghost's own provider, and each provider's
 * events are read back into Ghost's analytics. The provider contract suite checks each provider
 * on its own; this checks that Ghost works the same through either.
 *
 * Analytics choose their active provider at boot, and this project boots Ghost once per worker
 * with the default, Mailgun. Helo's events are read as those of a provider Ghost has recently
 * sent through, as on a site that switched to Helo.
 */

/** Mailgun's analytics job names for each stream; Helo's are named after them */
const STREAM_JOB_NAMES = [
  'email-analytics',
  'email-analytics-automation',
  'email-analytics-gifts',
].map((prefix) => ({
  latestNonOpened: `${prefix}-latest-others`,
  latestOpened: `${prefix}-latest-opened`,
  missing: `${prefix}-missing`,
  scheduled: `${prefix}-scheduled`,
}));

let agent: Awaited<ReturnType<typeof agentProvider.getAdminAPIAgent>>;
let schedulerKey: Parameters<typeof getSignedAdminToken>[0]['key'];

describe.each<EmailProviderName>(['mailgun', 'helo'])('email journeys through %s', (provider) => {
  let fake: FakeProviderApi;

  beforeAll(async function () {
    agent = await agentProvider.getAdminAPIAgent();
    await fixtureManager.init('newsletters', 'members:newsletters', 'integrations', 'api_keys');
    await agent.loginAsOwner();
    schedulerKey = await models.Integration.getApiKeyBySlug('ghost-scheduler', 'admin');
  });

  beforeEach(async function () {
    if (provider === 'mailgun') {
      fake = fakeMailgunApi();
      configUtils.set('bulkEmail:mailgun', FAKE_MAILGUN_CONFIG);
    } else {
      fake = fakeHeloApi({ allowHttpUnsubscribe: true });
      configUtils.set({ 'bulkEmail:provider': 'helo', 'bulkEmail:helo': FAKE_HELO_CONFIG });
      mockManager.mockLabsEnabled('heloEmailProvider');
    }
    await startAnalyticsFrom(minutesAgo(10));
  });

  afterEach(async function () {
    await DomainEvents.allSettled();
    await fake.close();
    sinon.restore();
    mockManager.restore();
    await configUtils.restore();
  });

  it('sends a newsletter to each subscriber and reads its deliveries and opens back', async function () {
    const email = await createPublishedPostEmail(agent);
    await waitForEmailStatus(email.id);
    await email.refresh();
    assert.equal(email.get('status'), 'submitted');

    const recipients: Array<{ member_email: string; member_uuid: string }> = await db
      .knex('email_recipients')
      .where({ email_id: email.id })
      .select('member_email', 'member_uuid');
    assert.ok(recipients.length > 1, 'Expected the default newsletter to have several subscribers');
    const deliveries = fake
      .deliveries()
      .filter((delivery) => delivery.stream === 'newsletters' && delivery.emailId === email.id);
    assert.deepEqual(
      deliveries.map(({ to }) => to).toSorted(),
      recipients.map(({ member_email }) => member_email).toSorted(),
    );

    for (const { member_email: to, member_uuid: uuid } of recipients) {
      const delivery = deliveries.find((candidate) => candidate.to === to)!;
      assert.equal(delivery.subject, email.get('subject'));
      // Each member gets their own unsubscribe link, with nothing left unsubstituted
      assert.ok(delivery.listUnsubscribe?.includes(`uuid=${uuid}`), delivery.listUnsubscribe ?? '');
      assert.ok(delivery.html.includes(uuid), `${to}'s email doesn't carry their uuid`);
      assert.doesNotMatch(delivery.html, /%recipient\.|\{\{/);
      assert.doesNotMatch(delivery.text, /%recipient\.|\{\{/);
    }

    const batches = await db.knex('email_batches').where({ email_id: email.id });
    assert.ok(batches.length > 0);
    for (const batch of batches) {
      assert.equal(batch.status, 'submitted');
      assert.equal(batch.email_provider, provider);
      assert.equal(batch.helo_broadcast_id !== null, provider === 'helo');
    }

    fake.publishEvents(
      deliveries.flatMap((delivery) => [
        eventFor(delivery, 'delivered', 'newsletters'),
        eventFor(delivery, 'opened', 'newsletters'),
      ]),
    );
    await emailAnalytics.getNewsletters().startFetch();

    const tracked = await db.knex('email_recipients').where({ email_id: email.id });
    for (const recipient of tracked) {
      assert.ok(recipient.delivered_at, `${recipient.member_email} wasn't marked delivered`);
      assert.ok(recipient.opened_at, `${recipient.member_email} wasn't marked opened`);
    }
  });

  it('sends an automation email to a new member and reads its delivery back', async function () {
    mockManager.mockLabsEnabled('automations');
    await setupAutomationsFixture();
    const schedulerAdapter = getAdapterManager().getAdapter('scheduling');
    sinon.stub(schedulerAdapter, 'schedule');
    assert('_pingUrl' in schedulerAdapter);
    sinon.stub(schedulerAdapter, '_pingUrl');
    sinon.stub(mailService.GhostMailer.prototype, 'send').resolves('Mail sent');

    try {
      const memberEmail = `journey-${provider}-${crypto.randomUUID()}@example.com`;
      await membersService.api.members.create({
        email: memberEmail,
        name: 'Journey Member',
        status: 'free',
        email_disabled: false,
      });
      await DomainEvents.allSettled();
      // The automation waits before its first email: make each step due, then poll
      const run = await db.knex('automation_runs').where({ member_email: memberEmail }).first();
      assert.ok(run, 'The new member was not enrolled');
      for (let poll = 0; poll < 3 && !fake.deliveries().length; poll += 1) {
        await db
          .knex('automation_run_steps')
          .where({ automation_run_id: run.id, status: 'pending' })
          .update({ ready_at: new Date(Date.now() - 1000) });
        await runAutomationsPoll();
      }

      const deliveries = fake.deliveries().filter(({ stream }) => stream === 'automations');
      assert.deepEqual(
        deliveries.map(({ to, subject }) => ({ to, subject })),
        [{ to: memberEmail, subject: 'Welcome!' }],
      );
      const [delivery] = deliveries;
      assert.ok(delivery.listUnsubscribe, 'An automation email needs a List-Unsubscribe');

      const recipient = await db
        .knex('automated_email_recipients')
        .where({ member_email: memberEmail })
        .first();
      assert.ok(recipient, 'The automation email was not recorded');
      assert.equal(recipient[`${provider}_message_id`], delivery.messageId);

      fake.publishEvents([eventFor(delivery, 'delivered', 'automations')]);
      await emailAnalytics.getAutomations().startFetch();

      const tracked = await db
        .knex('automated_email_recipients')
        .where({ id: recipient.id })
        .first();
      assert.ok(tracked.delivered_at, 'The automation email was not marked delivered');
    } finally {
      await cleanupAutomationsFixture();
      await db.knex('members').where('email', 'like', `journey-${provider}-%`).del();
    }
  });

  it('sends a gift email and reads its delivery back', async function () {
    const delivery = await createPendingGiftDelivery(provider);

    DomainEvents.dispatch(SendGiftDeliveryEvent.create({ deliveryId: delivery.id }));
    await DomainEvents.allSettled();

    const sent = await models.GiftDelivery.findOne({ id: delivery.id }, { require: true });
    assert.equal(sent.get('status'), 'sent');
    assert.equal(sent.get('email_provider'), provider);
    const deliveries = fake.deliveries().filter(({ stream }) => stream === 'gifts');
    assert.deepEqual(
      deliveries.map(({ to }) => to),
      [delivery.get('recipient_email')],
    );
    assert.equal(sent.get('email_provider_message_id'), deliveries[0].messageId);

    fake.publishEvents([eventFor(deliveries[0], 'delivered', 'gifts')]);
    await emailAnalytics.getGifts().startFetch();

    const tracked = await models.GiftDelivery.findOne({ id: delivery.id }, { require: true });
    assert.equal(tracked.get('outcome'), 'delivered');
  });
});

function minutesAgo(minutes: number): Date {
  return new Date(Date.now() - minutes * 60 * 1000);
}

/** The provider's event for one delivery, dated inside the window analytics fetch next */
function eventFor(
  delivery: Delivery,
  type: 'delivered' | 'opened',
  stream: PublishedEvent['stream'],
): PublishedEvent {
  return {
    id: crypto.randomUUID(),
    type,
    stream,
    recipientEmail: delivery.to,
    ...(delivery.emailId ? { emailId: delivery.emailId } : {}),
    providerId: delivery.messageId,
    timestamp: minutesAgo(type === 'delivered' ? 3 : 2),
    error: null,
    suppressed: false,
  };
}

/**
 * Starts every stream's analytics from this time, for both providers: the jobs that store each
 * fetch's cursor say they finished then, and the active provider forgets the cursor it holds.
 * Helo's analytics hold none: in this project only this file sends through Helo
 */
async function startAnalyticsFrom(since: Date): Promise<void> {
  const names = (['mailgun', 'helo'] as const)
    .flatMap((provider) =>
      STREAM_JOB_NAMES.map((streamNames) => emailAnalytics.jobNamesFor(provider, streamNames)),
    )
    .flatMap(({ latestNonOpened, latestOpened, missing }) => [
      latestNonOpened,
      latestOpened,
      missing,
    ]);
  for (const name of names) {
    await db
      .knex('jobs')
      .insert({
        id: crypto.randomBytes(12).toString('hex'),
        name,
        created_at: since,
        started_at: since,
        finished_at: since,
        status: 'finished',
      })
      .onConflict('name')
      .merge({ started_at: since, finished_at: since, status: 'finished' });
  }
  for (const pipeline of [
    emailAnalytics.getNewsletters(),
    emailAnalytics.getAutomations(),
    emailAnalytics.getGifts(),
  ]) {
    for (const data of Object.values(pipeline.active.service.getStatus()) as Array<{
      lastEventTimestamp?: Date;
      lastBegin?: Date;
    }>) {
      delete data.lastEventTimestamp;
      delete data.lastBegin;
    }
  }
}

async function runAutomationsPoll(): Promise<void> {
  const token = getSignedAdminToken({
    publishedAt: new Date().toISOString(),
    apiUrl: '/admin/',
    key: schedulerKey,
  });
  await agent.put(`automations/poll/?token=${token}`).expectStatus(204).expectEmptyBody();
  await DomainEvents.allSettled();
}

async function createPendingGiftDelivery(provider: EmailProviderName) {
  const key = `${provider}-${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date();
  const paidTier = await models.Product.findOne({ type: 'paid' }, { require: true });
  const gift = await models.Gift.add({
    token: `journey-${key}`,
    buyer_email: `buyer-${key}@example.com`,
    buyer_member_id: null,
    buyer_name: 'Gift Buyer',
    recipient_name: 'Gift Recipient',
    personal_message: 'Enjoy your gift!',
    redeemer_member_id: null,
    tier_id: paidTier.id,
    cadence: 'year',
    duration: 1,
    currency: 'usd',
    amount: 5000,
    stripe_checkout_session_id: `cs_journey_${key}`,
    stripe_payment_intent_id: `pi_journey_${key}`,
    consumes_at: null,
    expires_at: new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000),
    status: 'purchased',
    purchased_at: now,
    redeemed_at: null,
    consumed_at: null,
    expired_at: null,
    refunded_at: null,
    consumes_soon_reminder_sent_at: null,
  });
  return models.GiftDelivery.add({
    gift_id: gift.id,
    recipient_email: `recipient-${key}@example.com`,
    status: 'pending',
    scheduled_at: null,
    started_at: null,
    email_sent_at: null,
    email_provider_message_id: null,
    outcome: 'unknown',
    outcome_at: null,
    outcome_error: null,
  });
}
