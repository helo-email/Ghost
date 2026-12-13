import assert from 'node:assert/strict';
import sinon from 'sinon';
import { IncorrectUsageError } from '@tryghost/errors';
import type serviceRoot from '../../../../../core/server/services/email-provider';
import type { Metrics } from '#foundation/metrics';
import { createLoggingFake } from '../../../../utils/logging-utils';

const ROOT_PATH = require.resolve('../../../../../core/server/services/email-provider');
const config = require('../../../../../core/shared/config');
const labs = require('../../../../../core/shared/labs');
const settingsCache = require('../../../../../core/shared/settings-cache');

describe('Email provider service root', function () {
  let originalModule: NodeJS.Module | undefined;
  let root: typeof serviceRoot;
  let sandbox: sinon.SinonSandbox;
  /** What boot hands the root: Ghost's config, logger and metrics */
  let site: Parameters<typeof serviceRoot.init>[0];

  beforeEach(function () {
    sandbox = sinon.createSandbox();
    site = {
      config,
      logging: createLoggingFake(),
      metrics: { metric: sinon.stub().resolves(null) } as unknown as Metrics,
    };
    // Reload only the root and restore its cache entry for other tests' consumers.
    originalModule = require.cache[ROOT_PATH];
    delete require.cache[ROOT_PATH];
    root = require(ROOT_PATH).default as typeof serviceRoot;
  });

  afterEach(function () {
    sandbox.restore();
    if (originalModule) {
      require.cache[ROOT_PATH] = originalModule;
    } else {
      delete require.cache[ROOT_PATH];
    }
  });

  /** Sets `bulkEmail.provider` and the `heloEmailProvider` flag, which are read on every call */
  function select({ provider, flag }: { provider?: string; flag: boolean }) {
    const getConfig = sandbox.stub(config, 'get').callThrough();
    getConfig.withArgs('bulkEmail:provider').returns(provider);
    sandbox.stub(labs, 'isSet').callThrough().withArgs('heloEmailProvider').returns(flag);
    return getConfig;
  }

  it('requires initialization and retains one provider, which sends through Mailgun by default', async function () {
    assert.throws(() => root.service, IncorrectUsageError);

    await Promise.all([root.init(site), root.init(site)]);
    const provider = root.service;
    assert.equal(provider.name, 'mailgun');
    assert.equal(provider.current().name, 'mailgun');
    assert.deepEqual(
      provider.all.map(({ name }) => name),
      ['mailgun', 'helo'],
    );
    assert.equal(typeof provider.events.fetchEvents, 'function');
    assert.equal(typeof provider.suppressions.remove, 'function');
    assert.equal(provider.batchOutcomes, undefined);

    await root.init(site);
    assert.equal(root.service, provider);
  });

  it('sends through Helo only while bulkEmail.provider is helo and the flag is on', async function () {
    await root.init(site);
    const helo = root.service.all.find(({ name }) => name === 'helo');

    select({ provider: 'helo', flag: true });
    assert.equal(root.service.name, 'helo');
    assert.equal(root.service.current(), helo);
    assert.equal(root.service.events, helo?.events);
    assert.equal(root.service.suppressions, helo?.suppressions);
    assert.equal(typeof root.service.batchOutcomes?.readOutcome, 'function');
    assert.deepEqual(
      [...root.service.capabilities.removableSuppressions],
      ['bounce', 'unsubscribe'],
    );
    sandbox.restore();

    select({ provider: 'helo', flag: false });
    assert.equal(root.service.name, 'mailgun');
    sandbox.restore();

    select({ provider: 'mailgun', flag: true });
    assert.equal(root.service.name, 'mailgun');
  });

  it('passes each call to the provider chosen at that moment', async function () {
    await root.init(site);
    const [mailgun, helo] = root.service.all;
    const mailgunSend = sandbox.stub(mailgun, 'sendSingle').resolves({ messageId: 'm' });
    const heloSend = sandbox.stub(helo, 'sendSingle').resolves({ messageId: 'h' });
    const isSet = sandbox.stub(labs, 'isSet').callThrough();
    sandbox.stub(config, 'get').callThrough().withArgs('bulkEmail:provider').returns('helo');
    const email = {} as Parameters<typeof mailgun.sendSingle>[0];

    isSet.withArgs('heloEmailProvider').returns(true);
    assert.deepEqual(await root.service.sendSingle(email), { messageId: 'h' });
    isSet.withArgs('heloEmailProvider').returns(false);
    assert.deepEqual(await root.service.sendSingle(email), { messageId: 'm' });

    sinon.assert.calledOnceWithExactly(heloSend, email);
    sinon.assert.calledOnceWithExactly(mailgunSend, email);
  });

  it('reads the Mailgun configuration from config and settings on each call', async function () {
    await root.init(site);
    const getConfig = sandbox.stub(config, 'get').callThrough();
    getConfig.withArgs('bulkEmail').returns(undefined);
    const settings: Record<string, string | undefined> = {};
    sandbox.stub(settingsCache, 'get').callsFake((key: unknown) => settings[key as string]);

    assert.equal(root.service.isConfigured(), false);

    settings.mailgun_api_key = 'key';
    settings.mailgun_domain = 'mg.example.com';
    settings.mailgun_base_url = 'https://api.mailgun.net/v3';
    assert.equal(root.service.isConfigured(), true);

    getConfig.withArgs('bulkEmail').returns({
      mailgun: { apiKey: 'k', domain: 'd', baseUrl: 'https://api.eu.mailgun.net/v3' },
    });
    delete settings.mailgun_api_key;
    assert.equal(root.service.isConfigured(), true);
  });

  it('reads the Helo configuration from config on each call', async function () {
    await root.init(site);
    const getConfig = select({ provider: 'helo', flag: true });
    getConfig.withArgs('bulkEmail:helo:apiKey').returns(undefined);

    assert.equal(root.service.isConfigured(), false);

    getConfig.withArgs('bulkEmail:helo:apiKey').returns('helo-key');
    assert.equal(root.service.isConfigured(), true);
  });
});
