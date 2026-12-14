import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sinon from 'sinon';
import { EmailProviderError } from '../../../../../../core/server/lib/email-providers/errors';
import { heloTags } from '../../../../../../core/server/lib/email-providers/helo/helo-api';
import { toSimpleTemplate } from '../../../../../../core/server/lib/email-providers/helo/helo-template';
import { LIST_UNSUBSCRIBE_REPLACEMENT_ID } from '../../../../../../core/server/lib/email-providers/sending';
import { runEmailProviderContractTests } from '../../../../../utils/email-provider-contract';
import {
  ADA,
  GRACE,
  MARKUP_NAME,
  REPLACEMENT_SYNTAX_NAME,
  batchEmail,
  isIncorrectUsage,
  manyMembers,
  memberCalled,
  messageBatch,
  singleEmail,
} from '../../../../../utils/email-provider-contract/fixtures';
import { HELO_CHANNEL_ID, createHeloHarness, type HeloHarness } from './helo-harness';

const SEND_OPTIONS = { openTrackingEnabled: false, clickTrackingEnabled: false };

describe('Helo sender', function () {
  runEmailProviderContractTests(createHeloHarness, { describe, it });

  let harness: HeloHarness | null = null;

  const setup = (options: Partial<Parameters<typeof createHeloHarness>[0]> = {}) => {
    harness = createHeloHarness({ configured: true, ...options });
    return harness;
  };

  afterEach(async function () {
    await harness?.close();
    harness = null;
    sinon.restore();
  });

  describe('sendBatch', function () {
    it('sends the broadcast in the golden file', async function () {
      const { provider: sender, sendRequests } = setup({ tag: 'site 1234' });
      const batch = batchEmail([
        ADA,
        memberCalled(MARKUP_NAME, 4),
        memberCalled(REPLACEMENT_SYNTAX_NAME, 5),
      ]);

      const result = await sender.sendBatch(batch, {
        openTrackingEnabled: true,
        clickTrackingEnabled: true,
        expectedRecipientCount: 3,
        batchId: 'batch-1',
      });

      const [request] = sendRequests();
      assert.deepEqual(request.body, readFixture('send-broadcast-request.json'));
      assert.equal(request.headers['x-helo-idempotency-key'], 'batch-1');
      assert.equal(request.headers['x-helo-channel-id'], HELO_CHANNEL_ID);
      assert.deepEqual(result, { messageId: null, providerBatchId: result.providerBatchId });
      assert.match(result.providerBatchId ?? '', /^[0-9a-f-]{36}$/);
    });

    it('sends a test email with a key of its own, and nothing tying it to an email', async function () {
      const { provider: sender, sendRequests } = setup();

      await sender.sendBatch(batchEmail([ADA], { emailId: null }), SEND_OPTIONS);

      const [request] = sendRequests();
      assert.match(request.headers['x-helo-idempotency-key'] ?? '', /^[0-9a-f-]{36}$/);
      assert.deepEqual(request.body.metadata, {});
      assert.deepEqual(request.body.tags, ['bulk-email']);
    });

    it('answers a retried batch with the broadcast it already sent', async function () {
      const { provider: sender, sendRequests } = setup();
      const options = { ...SEND_OPTIONS, batchId: 'batch-1' };

      const first = await sender.sendBatch(batchEmail([ADA, GRACE]), options);
      const retried = await sender.sendBatch(batchEmail([ADA, GRACE]), options);

      assert.equal(retried.providerBatchId, first.providerBatchId);
      assert.equal(sendRequests().length, 1);
    });

    it("doesn't know the outcome when a retried batch's content changed", async function () {
      const { provider: sender } = setup();
      const options = { ...SEND_OPTIONS, batchId: 'batch-1' };
      await sender.sendBatch(batchEmail([ADA, GRACE]), options);

      const error = await rejection(sender.sendBatch(batchEmail([ADA]), options));

      assert.equal(error.failure, 'outcome-unknown');
      assert.equal(error.statusCode, 409);
    });

    it('refuses a domain override, since Helo sends from the channel’s domains', async function () {
      const { provider: sender, deliveries } = setup();

      await assert.rejects(
        sender.sendBatch(
          { ...batchEmail([ADA]), domainOverride: 'fallback.example.com' },
          SEND_OPTIONS,
        ),
        isIncorrectUsage,
      );
      assert.deepEqual(deliveries(), []);
    });

    it("names the site's http URL when Helo refuses its unsubscribe link", async function () {
      const { provider: sender, deliveries } = setup();

      const error = await rejection(
        sender.sendBatch(withHttpUnsubscribe(batchEmail([ADA, GRACE])), SEND_OPTIONS),
      );

      assert.equal(error.failure, 'permanent');
      assert.equal(error.providerCode, 'unsubscribe_header_invalid');
      assert.equal(error.statusCode, 422);
      assert.equal(
        error.message,
        "Helo only sends marketing email whose unsubscribe link uses https, and this site's URL is http://site.example.com. Set Ghost's url to an https address",
      );
      assert.deepEqual(deliveries(), []);
    });

    it('takes 10,000 recipients at a time, or bulkEmail.batchSize', async function () {
      assert.equal(setup().provider.getMaximumRecipients(), 10_000);
      await harness?.close();

      const { provider: sender, deliveries } = setup({ batchSize: 2 });
      assert.equal(sender.getMaximumRecipients(), 2);
      await assert.rejects(
        sender.sendBatch(batchEmail(manyMembers(3)), SEND_OPTIONS),
        isIncorrectUsage,
      );
      assert.deepEqual(deliveries(), []);
    });
  });

  describe('sendMessages', function () {
    it('sends each recipient the message in the golden file', async function () {
      const { provider: sender, sendRequests } = setup({ tag: 'site 1234' });

      const results = await sender.sendMessages(messageBatch([ADA]));

      const [request] = sendRequests();
      assert.equal(request.path, '/send/broadcast/message');
      assert.deepEqual(request.body, readFixture('send-message-request.json'));
      assert.equal(request.headers['x-helo-channel-id'], HELO_CHANNEL_ID);
      assert.equal(results.get(`step-${ADA.uuid}`)?.status, 'accepted');
    });

    it("leaves open tracking off when the batch doesn't track opens", async function () {
      const { provider: sender, sendRequests } = setup();

      await sender.sendMessages(messageBatch([ADA], { trackOpens: false }));

      assert.deepEqual(sendRequests()[0].body.tracking, { opens: false, links: false });
    });

    it('uses a short recipient key as the idempotency key, and hashes a long one to fit', async function () {
      const { provider: sender, sendRequests } = setup();
      const long = `step-${'x'.repeat(40)}`;

      await sender.sendMessages(
        messageBatch([
          { ...ADA, key: 'step-1' },
          { ...GRACE, key: long },
        ]),
      );

      const keys = sendRequests().map(({ headers }) => headers['x-helo-idempotency-key']);
      assert.deepEqual(
        keys.toSorted(),
        ['step-1', crypto.createHash('sha256').update(long).digest('hex').slice(0, 32)].toSorted(),
      );
    });

    it('fails a suppressed recipient without logging it, and sends to the others', async function () {
      const { provider: sender, suppress, deliveries, loggedErrors } = setup();
      suppress(GRACE.email);

      const results = await sender.sendMessages(messageBatch([ADA, GRACE]));

      const suppressed = results.get(`step-${GRACE.uuid}`);
      assert.equal(suppressed?.status, 'failed');
      assert.equal(suppressed.error.providerCode, 'recipients_suppressed');
      assert.equal(suppressed.error.failure, 'permanent');
      assert.equal(suppressed.error.recipientSuppressed, true);
      assert.equal(results.get(`step-${ADA.uuid}`)?.status, 'accepted');
      assert.deepEqual(
        deliveries().map(({ to }) => to),
        [ADA.email],
      );
      assert.deepEqual(loggedErrors(), []);
    });

    it("names the site's http URL when Helo refuses a recipient's unsubscribe link", async function () {
      const { provider: sender, deliveries } = setup();

      const results = await sender.sendMessages(withHttpUnsubscribe(messageBatch([ADA])));

      const result = results.get(`step-${ADA.uuid}`);
      assert.equal(result?.status, 'failed');
      assert.equal(result.error.failure, 'permanent');
      assert.equal(result.error.providerCode, 'unsubscribe_header_invalid');
      assert.match(result.error.message, /this site's URL is http:\/\/site\.example\.com\./);
      assert.deepEqual(deliveries(), []);
    });

    it('refuses a channel in helo unsubscribe mode before sending anything', async function () {
      const { provider: sender, setUnsubscribeMode, deliveries } = setup();
      setUnsubscribeMode('helo');

      const error = await rejection(sender.sendMessages(messageBatch([ADA, GRACE])));

      assert.equal(error.failure, 'permanent');
      assert.deepEqual(deliveries(), []);
    });

    it('takes 100 messages at a time', async function () {
      const { provider: sender, deliveries } = setup();

      assert.equal(sender.getMaximumMessages(), 100);
      await assert.rejects(sender.sendMessages(messageBatch(manyMembers(101))), isIncorrectUsage);
      assert.deepEqual(deliveries(), []);
    });
  });

  describe('sendSingle', function () {
    it('sends the transactional email in the golden file', async function () {
      const { provider: sender, sendRequests } = setup({ tag: 'site 1234' });

      await sender.sendSingle(singleEmail());

      const [request] = sendRequests();
      assert.equal(request.path, '/send/transactional');
      assert.deepEqual(request.body, readFixture('send-transactional-request.json'));
    });

    it("doesn't read the channel, since its unsubscribe mode doesn't apply", async function () {
      const { provider: sender, setUnsubscribeMode, deliveries, channelReads } = setup();
      setUnsubscribeMode('helo');

      await sender.sendSingle(singleEmail());

      assert.equal(channelReads(), 0);
      assert.equal(deliveries().length, 1);
    });
  });

  describe('channel check', function () {
    it('sends through a channel in external unsubscribe mode', async function () {
      const { provider: sender, setUnsubscribeMode, deliveries } = setup();
      setUnsubscribeMode('external');

      await sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS);

      assert.equal(deliveries().length, 1);
    });

    for (const mode of ['helo', null]) {
      it(`refuses to send through a channel in ${mode ?? 'the default'} unsubscribe mode`, async function () {
        const { provider: sender, setUnsubscribeMode, deliveries } = setup();
        setUnsubscribeMode(mode);

        const error = await rejection(sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS));

        assert.equal(error.failure, 'permanent');
        assert.match(error.message, /unsubscribe mode is "helo"\. Set it to "delegated"/);
        assert.deepEqual(deliveries(), []);
      });
    }

    it('asks for Channels: Read when the API key cannot read the channel', async function () {
      const { provider: sender, failChannelRead, deliveries } = setup();
      failChannelRead(403);

      const error = await rejection(sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS));

      assert.equal(error.failure, 'permanent');
      assert.equal(error.statusCode, 403);
      assert.match(error.message, /Channels: Read/);
      assert.deepEqual(deliveries(), []);
    });

    it("finds a channel-scoped API key's channel when config names none", async function () {
      const { provider: sender, sendRequests, channelReads } = setup({ channelInConfig: false });

      await sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS);

      assert.equal(channelReads(), 1);
      assert.equal(sendRequests()[0].headers['x-helo-channel-id'], undefined);
    });

    it('asks for a channel id when the API key can use several channels', async function () {
      const { provider: sender, deliveries } = setup({ channelInConfig: false, accountKey: true });

      const error = await rejection(sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS));

      assert.equal(error.failure, 'permanent');
      assert.match(error.message, /bulkEmail\.helo\.channelId/);
      assert.deepEqual(deliveries(), []);
    });

    it('reads the channel once for a newsletter’s batches, and again five minutes later', async function () {
      const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
      const { provider: sender, channelReads } = setup();

      await sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS);
      await sender.sendBatch(batchEmail([GRACE]), SEND_OPTIONS);
      assert.equal(channelReads(), 1);

      clock.tick(5 * 60 * 1000 + 1);
      await sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS);
      assert.equal(channelReads(), 2);
    });

    it('reads the channel again after a failed check', async function () {
      const { provider: sender, setUnsubscribeMode, deliveries, channelReads } = setup();
      setUnsubscribeMode('helo');
      await rejection(sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS));

      setUnsubscribeMode('delegated');
      await sender.sendBatch(batchEmail([ADA]), SEND_OPTIONS);

      assert.equal(channelReads(), 2);
      assert.equal(deliveries().length, 1);
    });
  });

  describe('toSimpleTemplate', function () {
    it("refuses a replacement id that can't be a placeholder", function () {
      assert.throws(
        () =>
          toSimpleTemplate({ subject: '', html: '%%{a.b}%%', plaintext: '' }, [
            { id: 'a.b', token: /%%\{a\.b\}%%/g },
          ]),
        isIncorrectUsage,
      );
    });
  });

  describe('heloTags', function () {
    it('keeps five tags Helo accepts, without repeats', function () {
      assert.deepEqual(
        heloTags(['bulk-email', null, 'site 1234', 'bulk-email', 'a', 'b', 'c', 'd']),
        ['bulk-email', 'site-1234', 'a', 'b', 'c'],
      );
    });
  });
});

/** The batch as a site on http would send it */
function withHttpUnsubscribe<
  T extends {
    recipients: ReadonlyArray<{ replacements: ReadonlyArray<{ id: string; value: string }> }>;
  },
>(email: T): T {
  return {
    ...email,
    recipients: email.recipients.map((recipient) => ({
      ...recipient,
      replacements: recipient.replacements.map((replacement) =>
        replacement.id === LIST_UNSUBSCRIBE_REPLACEMENT_ID
          ? { ...replacement, value: replacement.value.replace(/^https:/, 'http:') }
          : replacement,
      ),
    })),
  };
}

function readFixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
}

async function rejection(promise: Promise<unknown>): Promise<EmailProviderError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(
      err instanceof EmailProviderError,
      `expected an EmailProviderError, got ${String(err)}`,
    );
    return err;
  }
  assert.fail('expected the send to fail');
}
