import assert from 'node:assert/strict';
import sinon from 'sinon';
import { EmailAnalyticsPipeline } from '../../../../../core/server/services/email-analytics/email-analytics-pipeline';
import type { EmailAnalyticsServiceWrapper } from '../../../../../core/server/services/email-analytics/email-analytics-service-wrapper';
import { createLoggingFake } from '../../../../utils/logging-utils';

function createWrapper(calls: string[], name: string) {
  return {
    startFetch: sinon.stub().callsFake(async () => {
      calls.push(name);
    }),
    onPreStop: sinon.stub(),
    onStart: sinon.stub(),
    service: {
      schedule: sinon.stub().resolves(),
      cancelScheduled: sinon.stub().resolves(),
    },
  };
}

type FakeWrapper = ReturnType<typeof createWrapper>;

function asWrapper(wrapper: FakeWrapper) {
  return wrapper as unknown as EmailAnalyticsServiceWrapper;
}

describe('EmailAnalyticsPipeline', function () {
  let calls: string[];
  let mailgun: FakeWrapper;
  let helo: FakeWrapper;
  let mailgunHasRecentSends: sinon.SinonStub;
  let logging: ReturnType<typeof createLoggingFake>;
  let pipeline: EmailAnalyticsPipeline;

  beforeEach(function () {
    calls = [];
    mailgun = createWrapper(calls, 'mailgun');
    helo = createWrapper(calls, 'helo');
    mailgunHasRecentSends = sinon.stub().resolves(true);
    logging = createLoggingFake();
    pipeline = new EmailAnalyticsPipeline({
      active: {
        provider: 'helo',
        wrapper: asWrapper(helo),
        hasRecentSends: sinon.stub().rejects(new Error('The active provider is never checked')),
      },
      others: [
        {
          provider: 'mailgun',
          wrapper: asWrapper(mailgun),
          hasRecentSends: mailgunHasRecentSends,
        },
      ],
      logging,
    });
  });

  afterEach(function () {
    sinon.restore();
  });

  it('reports the active provider', function () {
    assert.equal(pipeline.active, helo);
  });

  it('fetches from the active provider, then from one that sent lately', async function () {
    await pipeline.startFetch();

    assert.deepEqual(calls, ['helo', 'mailgun']);
  });

  it('stops reading a provider once it has sent nothing lately', async function () {
    mailgunHasRecentSends.resolves(false);

    await pipeline.startFetch();

    assert.deepEqual(calls, ['helo']);
  });

  it('still fetches from the active provider when checking another fails', async function () {
    mailgunHasRecentSends.rejects(new Error('Database unavailable'));

    await pipeline.startFetch();

    assert.deepEqual(calls, ['helo']);
    sinon.assert.calledOnceWithExactly(
      logging.error,
      sinon.match.instanceOf(Error),
      "[EmailAnalytics] Could not check mailgun's recent sends",
    );
  });

  it('schedules and cancels a backfill with every provider', async function () {
    const window = { begin: new Date('2026-12-01'), end: new Date('2026-12-02') };

    await pipeline.schedule(window);
    await pipeline.cancelScheduled();

    for (const wrapper of [helo, mailgun]) {
      sinon.assert.calledOnceWithExactly(wrapper.service.schedule, window);
      sinon.assert.calledOnce(wrapper.service.cancelScheduled);
    }
  });

  it('stops and restarts every provider', function () {
    pipeline.onPreStop();
    pipeline.onStart();

    for (const wrapper of [helo, mailgun]) {
      sinon.assert.calledOnce(wrapper.onPreStop);
      sinon.assert.calledOnce(wrapper.onStart);
    }
  });
});
