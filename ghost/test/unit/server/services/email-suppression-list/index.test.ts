import assert from 'node:assert/strict';
import sinon from 'sinon';

const ROOT_PATH = require.resolve('../../../../../core/server/services/email-suppression-list');
const SERVICE_PATH =
  require.resolve('../../../../../core/server/services/email-suppression-list/service');
const DomainEvents = require(require.resolve('@tryghost/domain-events', { paths: [ROOT_PATH] }));
const models = require('../../../../../core/server/models');
const config = require('../../../../../core/shared/config');
const emailProvider = require('../../../../../core/server/services/email-provider').default;
const MailgunEmailSuppressionList = require('../../../../../core/server/services/email-suppression-list/mailgun-email-suppression-list');

describe('Email suppression list service root', function () {
  let sandbox: sinon.SinonSandbox;

  beforeEach(function () {
    sandbox = sinon.createSandbox();
  });

  afterEach(function () {
    sandbox.restore();
  });

  it('exports one retained instance that removes suppressions through the email provider', async function () {
    const root = require(ROOT_PATH);
    await emailProvider.init({ config });

    assert.ok(root instanceof MailgunEmailSuppressionList);
    assert.equal(root.Suppression, models.Suppression);
    assert.equal(root.getSuppressionGateway(), emailProvider.service.suppressions);
    // Retained across requires: consumers capture this one object.
    assert.equal(require(ROOT_PATH), root);
  });

  describe('a freshly evaluated root', function () {
    let originalRoot: NodeJS.Module | undefined;
    let originalService: NodeJS.Module | undefined;

    beforeEach(function () {
      // Only cold-load the root and service. Restore the cached entries afterwards
      // so retained consumers keep their instance.
      originalRoot = require.cache[ROOT_PATH];
      originalService = require.cache[SERVICE_PATH];
      delete require.cache[ROOT_PATH];
      delete require.cache[SERVICE_PATH];
    });

    afterEach(function () {
      require.cache[ROOT_PATH] = originalRoot;
      require.cache[SERVICE_PATH] = originalService;
    });

    it('subscribes to nothing until init', function () {
      const subscribe = sandbox.stub(DomainEvents, 'subscribe');

      const root = require(ROOT_PATH);

      assert.notEqual(root, originalRoot?.exports);
      sinon.assert.notCalled(subscribe);
    });

    it('can be required before the email provider is initialized', function () {
      let reads = 0;
      sandbox.stub(emailProvider, 'service').get(() => {
        reads += 1;
        throw new Error('Email provider is not initialized');
      });

      const root = require(ROOT_PATH);

      assert.ok(root instanceof MailgunEmailSuppressionList);
      assert.equal(reads, 0);
    });

    it('serves reads and removals before its own init through the model and the provider', async function () {
      await emailProvider.init({ config });
      const root = require(ROOT_PATH);
      const created = new Date('2020-01-01T00:00:00Z');
      const findOne = sandbox
        .stub(models.Suppression, 'findOne')
        .resolves({ get: (key: string) => ({ reason: 'spam', created_at: created })[key] });
      const destroy = sandbox.stub(models.Suppression, 'destroy').resolves();
      const remove = sandbox.stub(emailProvider.service.suppressions, 'remove').resolves('removed');

      const data = await root.getSuppressionData('a@example.com');
      assert.deepEqual(
        { ...data },
        { suppressed: true, info: { reason: 'spam', timestamp: created } },
      );
      sinon.assert.calledOnceWithExactly(findOne, { email: 'a@example.com' });

      assert.equal(await root.removeEmail('a@example.com'), true);
      assert.deepEqual(
        remove.getCalls().map(({ args }) => args),
        [
          ['a@example.com', 'bounce'],
          ['a@example.com', 'complaint'],
          ['a@example.com', 'unsubscribe'],
        ],
      );
      sinon.assert.calledOnce(destroy);
    });
  });
});
