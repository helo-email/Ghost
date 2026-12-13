import assert from 'node:assert/strict';
import ObjectId from 'bson-objectid';
import type { Knex } from 'knex';
import {
  Queries,
  type ProviderScope,
} from '../../../../core/server/services/email-analytics/lib/queries';

const { agentProvider, fixtureManager } = require('../../../utils/e2e-framework');
const { knex }: { knex: Knex } = require('../../../utils');
const models = require('../../../../core/server/models');

type Provider = 'mailgun' | 'helo';

// After every fixture delivery, whole seconds for MySQL's DATETIME
const mailgunDeliveredAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 60 * 60 * 1000);
const heloDeliveredAt = new Date(mailgunDeliveredAt.getTime() + 60 * 60 * 1000);
const newsletterSeed = {
  tableName: 'email_recipients',
  eventColumns: {
    delivered: 'delivered_at',
    opened: 'opened_at',
    failed: 'failed_at',
  },
};

function batchScope(provider: Provider): ProviderScope {
  return { kind: 'batch-provider', provider, batchIdColumn: 'batch_id' };
}

function batchSends(provider: Provider) {
  return {
    tableName: 'email_batches',
    sentAtColumn: 'created_at',
    providerScope: { kind: 'provider-column', provider, column: 'email_provider' } as const,
  };
}

function giftSends(provider: Provider) {
  return {
    tableName: 'gift_deliveries',
    sentAtColumn: 'email_sent_at',
    providerScope: { kind: 'provider-column', provider, column: 'email_provider' } as const,
  };
}

describe('Email analytics across a provider switch', function () {
  let queries: Queries;

  beforeAll(async function () {
    await agentProvider.getAdminAPIAgent();
    await fixtureManager.init('newsletters', 'members:newsletters', 'members:emails');
    queries = new Queries(knex);
  });

  describe('newsletters', function () {
    // The fixture batch predates provider columns, so it counts as Mailgun's
    let mailgunBatch: { id: string; email_id: string };
    let recipients: Array<{ id: string; delivered_at: Date | null }>;
    let heloBatchId: string;

    beforeEach(async function () {
      mailgunBatch = fixtureManager.get('email_batches', 0);
      recipients = await knex('email_recipients')
        .where('batch_id', mailgunBatch.id)
        .select('id', 'delivered_at');
      heloBatchId = ObjectId().toHexString();
      const now = new Date();
      await knex('email_batches').insert({
        id: heloBatchId,
        email_id: mailgunBatch.email_id,
        status: 'submitted',
        email_provider: 'helo',
        created_at: now,
        updated_at: now,
      });
    });

    afterEach(async function () {
      for (const { id, delivered_at } of recipients) {
        await knex('email_recipients')
          .where('id', id)
          .update({ batch_id: mailgunBatch.id, delivered_at });
      }
      await knex('email_batches').where('id', heloBatchId).del();
      await knex('jobs').where('name', 'like', 'provider-history-%').del();
    });

    it("seeds each provider's cursor from its own batches only", async function () {
      await knex('email_recipients')
        .where('id', recipients[0].id)
        .update({ delivered_at: mailgunDeliveredAt });
      await knex('email_recipients')
        .where('id', recipients[1].id)
        .update({ batch_id: heloBatchId, delivered_at: heloDeliveredAt });

      const cursor = (provider: Provider) =>
        queries.getLastEventTimestamp(`provider-history-${provider}`, ['delivered'], {
          ...newsletterSeed,
          providerScope: batchScope(provider),
        });

      assert.equal((await cursor('mailgun'))?.getTime(), mailgunDeliveredAt.getTime());
      assert.equal((await cursor('helo'))?.getTime(), heloDeliveredAt.getTime());
    });

    it('tells which providers sent a batch lately', async function () {
      const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      const later = new Date(Date.now() + 60 * 1000);

      assert.equal(await queries.hasProviderSendsSince(batchSends('mailgun'), monthAgo), true);
      assert.equal(await queries.hasProviderSendsSince(batchSends('helo'), monthAgo), true);
      assert.equal(await queries.hasProviderSendsSince(batchSends('helo'), later), false);

      await knex('email_batches').where('id', heloBatchId).del();
      assert.equal(await queries.hasProviderSendsSince(batchSends('helo'), monthAgo), false);
    });
  });

  describe('gifts', function () {
    let giftId: string;
    let deliveryId: string;

    beforeEach(async function () {
      const tier = await models.Product.findOne({ type: 'paid' }, { require: true });
      const token = ObjectId().toHexString();
      const gift = await models.Gift.add({
        token,
        tier_id: tier.id,
        buyer_email: 'buyer@example.com',
        cadence: 'year',
        duration: 1,
        currency: 'usd',
        amount: 5000,
        status: 'purchased',
        purchased_at: new Date(),
        expires_at: new Date('2030-01-01'),
        stripe_checkout_session_id: `cs_${token}`,
        stripe_payment_intent_id: `pi_${token}`,
      });
      giftId = gift.id;
      const delivery = await models.GiftDelivery.add({
        gift_id: gift.id,
        recipient_email: 'gift-recipient@example.com',
        status: 'sent',
        email_sent_at: new Date(),
        email_provider: 'helo',
        email_provider_message_id: 'provider-history-gift@example.com',
        outcome: 'unknown',
      });
      deliveryId = delivery.id;
    });

    afterEach(async function () {
      await knex('gift_deliveries').where('id', deliveryId).del();
      await knex('gifts').where('id', giftId).del();
    });

    it('tells which provider sent a gift email lately', async function () {
      const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      assert.equal(await queries.hasProviderSendsSince(giftSends('helo'), monthAgo), true);
      assert.equal(await queries.hasProviderSendsSince(giftSends('mailgun'), monthAgo), false);
    });
  });
});
