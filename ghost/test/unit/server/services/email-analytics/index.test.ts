import sinon from 'sinon';
import createKnex from 'knex';

import assert from 'node:assert/strict';
import { vi } from 'vitest';
type Analytics = typeof import('../../../../../core/server/services/email-analytics');
let analytics: Analytics;
let init: Analytics['init'];

describe('email analytics service', function () {
  const automationsApi = {
    getAutomatedEmailRecipientsByMessageIds: sinon.stub(),
    trackEmailDeliveredAndOpened: sinon.stub(),
  };
  const config = { get: sinon.stub() };
  const domainEvents = { dispatch: sinon.stub() };
  const metrics = { metric: sinon.stub() };
  const emailProvider = {
    name: 'mailgun' as const,
    events: { fetchEvents: sinon.stub() },
    capabilities: {
      scheduledDelivery: true,
      fallbackDomain: true,
      removableSuppressions: new Set<never>(),
      eventConsistencyWindowMs: 30 * 60 * 1000,
    },
  };
  const heloProvider = {
    ...emailProvider,
    name: 'helo' as const,
    events: { fetchEvents: sinon.stub() },
  };
  const giftDeliveryService = { recordOutcome: sinon.stub() };

  let newslettersInit: sinon.SinonStub;
  let automationsInit: sinon.SinonStub;
  let giftsInit: sinon.SinonStub;

  let dependencies: Parameters<typeof init>[0];

  beforeEach(async function () {
    config.get.reset();
    const createWrapper = () => ({
      startFetch: sinon.stub().resolves(),
      onPreStop: sinon.stub(),
      onStart: sinon.stub(),
    });
    newslettersInit = sinon.stub().returns(createWrapper());
    automationsInit = sinon.stub().returns(createWrapper());
    giftsInit = sinon.stub().returns(createWrapper());
    const constructors = {
      newsletters: newslettersInit,
      automations: automationsInit,
      gifts: giftsInit,
    };
    vi.resetModules();
    vi.doMock(
      '../../../../../core/server/services/email-analytics/email-analytics-service-wrapper',
      () => ({
        EmailAnalyticsServiceWrapper: function (options: { logName: keyof typeof constructors }) {
          return constructors[options.logName](options);
        },
      }),
    );
    analytics = await import('../../../../../core/server/services/email-analytics');
    init = analytics.init;

    dependencies = {
      automationsApi,
      config,
      db: {
        knex: createKnex({
          client: 'better-sqlite3',
          connection: {
            filename: ':memory:',
          },
          useNullAsDefault: true,
        }),
      },
      domainEvents,
      emailProviders: { active: emailProvider, others: [] },
      emailSuppressionList: {
        removeComplaint: sinon.stub(),
        removeUnsubscribe: sinon.stub(),
      },
      giftDeliveryService,
      membersRepository: {
        get: sinon.stub(),
        update: sinon.stub(),
      },
      models: {
        Email: {},
        EmailRecipientFailure: {},
        EmailSpamComplaintEvent: {},
      },
      metrics,
      prometheusClient: null,
    };
  });

  afterEach(async function () {
    await dependencies.db.knex.destroy();
    vi.doUnmock(
      '../../../../../core/server/services/email-analytics/email-analytics-service-wrapper',
    );
    vi.resetModules();
    sinon.restore();
  });

  it('guards access before initialization and retains independent executors', async function () {
    assert.throws(() => analytics.getNewsletters(), /initialized/);
    assert.throws(() => analytics.getAutomations(), /initialized/);
    assert.throws(() => analytics.getGifts(), /initialized/);
    init(dependencies);
    const wrappers = [analytics.getNewsletters(), analytics.getAutomations(), analytics.getGifts()];
    assert.equal(new Set(wrappers).size, 3);
    init(dependencies);
    assert.equal(analytics.getNewsletters(), wrappers[0]);
    assert.equal(analytics.getAutomations(), wrappers[1]);
    assert.equal(analytics.getGifts(), wrappers[2]);
    sinon.assert.calledOnce(newslettersInit);
    sinon.assert.calledOnce(automationsInit);
    sinon.assert.calledOnce(giftsInit);
  });

  it('signals every pipeline before the HTTP drain and re-arms them on restart', function () {
    const registerPreStopTask = sinon.stub();
    init({ ...dependencies, ghostServer: { registerPreStopTask } });
    const wrappers = [newslettersInit, automationsInit, giftsInit].map(
      (constructor) => constructor.firstCall.returnValue,
    );

    assert.deepEqual(
      registerPreStopTask.getCalls().map((call) => call.args[1]),
      [
        'Email analytics: newsletters (stop fetching)',
        'Email analytics: automations (stop fetching)',
        'Email analytics: gifts (stop fetching)',
        'Email analytics: Helo broadcasts (stop fetching)',
      ],
    );
    for (const call of registerPreStopTask.getCalls()) {
      call.args[0]();
    }
    for (const wrapper of wrappers) {
      sinon.assert.calledOnce(wrapper.onPreStop as sinon.SinonStub);
    }

    const restarted = { registerPreStopTask: sinon.stub() };
    init({ ...dependencies, ghostServer: restarted });
    sinon.assert.callCount(restarted.registerPreStopTask, 4);
    for (const wrapper of wrappers) {
      sinon.assert.calledOnce(wrapper.onStart as sinon.SinonStub);
    }
  });

  it('initializes newsletter, automation, and gift analytics on their own provider streams', function () {
    init(dependencies);

    sinon.assert.calledOnceWithExactly(
      newslettersInit,
      sinon.match({
        config,
        jobType: 'email-analytics-fetch-latest',
        emailProvider,
        stream: 'newsletters',
        jobNames: {
          latestNonOpened: 'email-analytics-latest-others',
          missing: 'email-analytics-missing',
          latestOpened: 'email-analytics-latest-opened',
          scheduled: 'email-analytics-scheduled',
        },
        cursorSeed: {
          tableName: 'email_recipients',
          eventColumns: {
            delivered: 'delivered_at',
            opened: 'opened_at',
            failed: 'failed_at',
          },
          providerScope: { kind: 'batch-provider', provider: 'mailgun', batchIdColumn: 'batch_id' },
        },
        metrics,
        createEventProcessor: sinon.match.func,
      }),
    );

    sinon.assert.calledOnceWithExactly(
      automationsInit,
      sinon.match({
        config,
        jobType: 'email-analytics-automation-fetch-latest',
        emailProvider,
        stream: 'automations',
        jobNames: {
          latestNonOpened: 'email-analytics-automation-latest-others',
          missing: 'email-analytics-automation-missing',
          latestOpened: 'email-analytics-automation-latest-opened',
          scheduled: 'email-analytics-automation-scheduled',
        },
        cursorSeed: {
          tableName: 'automated_email_recipients',
          eventColumns: {
            delivered: 'delivered_at',
            opened: 'opened_at',
          },
          providerScope: { kind: 'provider-message-id', column: 'mailgun_message_id' },
        },
        metrics,
        createEventProcessor: sinon.match.func,
      }),
    );

    sinon.assert.calledOnceWithExactly(
      giftsInit,
      sinon.match({
        config,
        jobType: 'email-analytics-gift-fetch-latest',
        emailProvider,
        stream: 'gifts',
        jobNames: {
          latestNonOpened: 'email-analytics-gifts-latest-others',
          missing: 'email-analytics-gifts-missing',
          latestOpened: 'email-analytics-gifts-latest-opened',
          scheduled: 'email-analytics-gifts-scheduled',
        },
        cursorSeed: {
          tableName: 'gift_deliveries',
          eventColumns: {
            delivered: 'outcome_at',
            failed: 'outcome_at',
          },
          providerScope: { kind: 'provider-column', provider: 'mailgun', column: 'email_provider' },
        },
        metrics,
        createEventProcessor: sinon.match.func,
      }),
    );
  });

  it('reads every other provider on its own jobs and its own sends', function () {
    init({ ...dependencies, emailProviders: { active: emailProvider, others: [heloProvider] } });

    sinon.assert.calledTwice(newslettersInit);
    sinon.assert.calledWithMatch(newslettersInit.secondCall, {
      emailProvider: heloProvider,
      jobNames: {
        latestNonOpened: 'email-analytics-helo-latest-others',
        missing: 'email-analytics-helo-missing',
        latestOpened: 'email-analytics-helo-latest-opened',
        scheduled: 'email-analytics-helo-scheduled',
      },
      cursorSeed: {
        providerScope: { kind: 'batch-provider', provider: 'helo', batchIdColumn: 'batch_id' },
      },
    });
    sinon.assert.calledTwice(automationsInit);
    sinon.assert.calledWithMatch(automationsInit.secondCall, {
      emailProvider: heloProvider,
      jobNames: { latestOpened: 'email-analytics-helo-automation-latest-opened' },
      cursorSeed: {
        providerScope: { kind: 'provider-message-id', column: 'helo_message_id' },
      },
    });
    sinon.assert.calledTwice(giftsInit);
    sinon.assert.calledWithMatch(giftsInit.secondCall, {
      emailProvider: heloProvider,
      jobNames: { latestOpened: 'email-analytics-helo-gifts-latest-opened' },
      cursorSeed: {
        providerScope: { kind: 'provider-column', provider: 'helo', column: 'email_provider' },
      },
    });
  });

  it("keeps Mailgun job names and renames every other provider's", function () {
    const jobNames = {
      latestNonOpened: 'email-analytics-latest-others',
      missing: 'email-analytics-missing',
      latestOpened: 'email-analytics-latest-opened',
      scheduled: 'email-analytics-scheduled',
    };

    assert.equal(analytics.jobNamesFor('mailgun', jobNames), jobNames);
    assert.deepEqual(analytics.jobNamesFor('helo', jobNames), {
      latestNonOpened: 'email-analytics-helo-latest-others',
      missing: 'email-analytics-helo-missing',
      latestOpened: 'email-analytics-helo-latest-opened',
      scheduled: 'email-analytics-helo-scheduled',
    });
  });

  it('registers Prometheus metrics for member stat aggregation', function () {
    const registerCounter = sinon.stub();

    init({
      ...dependencies,
      prometheusClient: {
        registerCounter,
        getMetric: sinon.stub(),
      },
    });

    sinon.assert.calledWith(
      registerCounter,
      sinon.match({
        name: 'email_analytics_aggregate_member_stats_count',
        help: 'Count of member stats aggregations',
      }),
    );
  });
});
