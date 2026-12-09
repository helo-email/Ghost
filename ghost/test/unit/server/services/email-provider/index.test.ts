import assert from 'node:assert/strict';
import sinon from 'sinon';
import { IncorrectUsageError } from '@tryghost/errors';
import type serviceRoot from '../../../../../core/server/services/email-provider';

const ROOT_PATH = require.resolve('../../../../../core/server/services/email-provider');
const config = require('../../../../../core/shared/config');
const settingsCache = require('../../../../../core/shared/settings-cache');
/** What boot hands the root: Ghost's config, the instance a direct import returns */
const site = { config };

describe('Email provider service root', function () {
  let originalModule: NodeJS.Module | undefined;
  let root: typeof serviceRoot;
  let sandbox: sinon.SinonSandbox;

  beforeEach(function () {
    sandbox = sinon.createSandbox();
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

  it('requires initialization and retains one Mailgun provider', async function () {
    assert.throws(() => root.service, IncorrectUsageError);

    await Promise.all([root.init(site), root.init(site)]);
    const provider = root.service;
    assert.equal(provider.name, 'mailgun');
    assert.equal(typeof provider.events.fetchEvents, 'function');
    assert.equal(typeof provider.suppressions.remove, 'function');

    await root.init(site);
    assert.equal(root.service, provider);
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
});
