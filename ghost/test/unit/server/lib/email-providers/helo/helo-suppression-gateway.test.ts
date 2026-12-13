import assert from 'node:assert/strict';
import { EmailProviderError } from '../../../../../../core/server/lib/email-providers/errors';
import { createHeloHarness, type HeloHarness } from './helo-harness';

const EMAIL = 'ada@example.com';

describe('Helo suppression gateway', function () {
  let harness: HeloHarness | null = null;

  const setup = (options: Partial<Parameters<typeof createHeloHarness>[0]> = {}) => {
    harness = createHeloHarness({ configured: true, ...options });
    return harness;
  };

  afterEach(async function () {
    await harness?.close();
    harness = null;
  });

  it('removes a bounce from both mail types', async function () {
    const { provider, suppress, suppression, suppressionRequests } = setup();
    suppress(EMAIL, 'bounce');

    assert.equal(await provider.suppressions.remove(EMAIL, 'bounce'), 'removed');

    assert.equal(suppression(EMAIL, 'broadcast'), null);
    assert.equal(suppression(EMAIL, 'transactional'), null);
    assert.deepEqual(suppressionRequests(), [
      { method: 'POST', mailType: 'broadcast', email: EMAIL },
      { method: 'POST', mailType: 'transactional', email: EMAIL },
    ]);
  });

  it('removes an unsubscribe from broadcasts only', async function () {
    const { provider, suppress, suppression, suppressionRequests } = setup();
    suppress(EMAIL, 'manual');

    assert.equal(await provider.suppressions.remove(EMAIL, 'unsubscribe'), 'removed');

    assert.equal(suppression(EMAIL, 'broadcast'), null);
    assert.equal(suppression(EMAIL, 'transactional'), 'manual');
    assert.deepEqual(
      suppressionRequests().map(({ mailType }) => mailType),
      ['broadcast'],
    );
  });

  it('has removed an address Helo holds nothing for, once the list confirms it', async function () {
    const { provider, suppressionRequests } = setup();

    assert.equal(await provider.suppressions.remove(EMAIL, 'bounce'), 'removed');

    assert.deepEqual(suppressionRequests(), [
      { method: 'POST', mailType: 'broadcast', email: EMAIL },
      { method: 'GET', mailType: 'broadcast', email: EMAIL },
      { method: 'POST', mailType: 'transactional', email: EMAIL },
      { method: 'GET', mailType: 'transactional', email: EMAIL },
    ]);
  });

  it('may not remove a bounce while Helo holds the address for a complaint', async function () {
    const { provider, suppress, suppression } = setup();
    suppress(EMAIL, 'complaint');

    assert.equal(await provider.suppressions.remove(EMAIL, 'bounce'), 'not-permitted');

    assert.equal(suppression(EMAIL, 'broadcast'), 'complaint');
    assert.equal(suppression(EMAIL, 'transactional'), 'complaint');
  });

  it("may not remove an unsubscribe Helo wrote when it couldn't reach Ghost", async function () {
    const { provider, suppress, suppression } = setup();
    suppress(EMAIL, 'unsubscribe');

    assert.equal(await provider.suppressions.remove(EMAIL, 'unsubscribe'), 'not-permitted');

    assert.equal(suppression(EMAIL, 'broadcast'), 'unsubscribe');
  });

  it('removes what it can from one mail type when the other keeps a suppression', async function () {
    const { provider, suppress, suppression } = setup();
    suppress(EMAIL, 'bounce');
    suppress(EMAIL, 'unsubscribe');

    assert.equal(await provider.suppressions.remove(EMAIL, 'bounce'), 'not-permitted');

    assert.equal(suppression(EMAIL, 'broadcast'), 'unsubscribe');
    assert.equal(suppression(EMAIL, 'transactional'), null);
  });

  it('may not remove a complaint, and asks Helo nothing', async function () {
    const { provider, suppress, suppressionRequests } = setup();
    suppress(EMAIL, 'complaint');

    assert.equal(await provider.suppressions.remove(EMAIL, 'complaint'), 'not-permitted');

    assert.deepEqual(suppressionRequests(), []);
  });

  it('finds the channel when the API key is scoped to it', async function () {
    const { provider, suppress, suppression } = setup({ channelInConfig: false });
    suppress(EMAIL, 'bounce');

    assert.equal(await provider.suppressions.remove(EMAIL, 'bounce'), 'removed');

    assert.equal(suppression(EMAIL, 'broadcast'), null);
  });

  it('logs and fails when the API key can use more than one channel and none is configured', async function () {
    const { provider, suppress, suppressionRequests, loggedErrors } = setup({
      channelInConfig: false,
      accountKey: true,
    });
    suppress(EMAIL, 'bounce');

    assert.equal(await provider.suppressions.remove(EMAIL, 'bounce'), 'failed');

    assert.deepEqual(suppressionRequests(), []);
    const [error] = loggedErrors();
    assert.ok(error instanceof EmailProviderError);
    assert.match(error.message, /more than one channel/);
  });

  it('logs and fails when Helo answers with an error', async function () {
    const { provider, suppress, failNextSuppressionRequest, suppression, loggedErrors } = setup();
    suppress(EMAIL, 'bounce');
    failNextSuppressionRequest();

    assert.equal(await provider.suppressions.remove(EMAIL, 'bounce'), 'failed');

    assert.equal(suppression(EMAIL, 'transactional'), 'bounce');
    const [error] = loggedErrors();
    assert.ok(error instanceof EmailProviderError);
    assert.equal(error.statusCode, 503);
  });
});
