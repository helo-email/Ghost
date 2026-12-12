import assert from 'node:assert/strict';

import sinon from 'sinon';

import { AutomationEmailAnalyticsBatchProcessor } from '../../../../../core/server/services/email-analytics/automation-email-analytics-batch-processor';
import { EventProcessingResult } from '../../../../../core/server/services/email-analytics/event-processing-result';
import type { AutomatedEmailRecipientByMessageId } from '../../../../../core/server/services/automations/automations-repository-2';

function buildRecipient(
  overrides: Partial<AutomatedEmailRecipientByMessageId> = {},
): AutomatedEmailRecipientByMessageId {
  return {
    id: 'recipient-1',
    messageId: 'message-1',
    automationActionRevisionId: 'revision-1',
    ...overrides,
  };
}

function buildAutomationsApi(recipients: AutomatedEmailRecipientByMessageId[] = []) {
  return {
    getAutomatedEmailRecipientsByMessageIds: sinon.stub().resolves(recipients),
    trackEmailDeliveredAndOpened: sinon.stub().resolves(),
  };
}

describe('AutomationEmailAnalyticsBatchProcessor', function () {
  afterEach(function () {
    sinon.restore();
  });

  describe('processBatch', function () {
    it('handles delivered', async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'helo',
      });
      const result = new EventProcessingResult();
      const fetchData: { lastEventTimestamp?: Date } = {};

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
        ],
        result,
        fetchData,
      );

      assert.deepEqual(result, new EventProcessingResult({ delivered: 1 }));
      assert.deepEqual(fetchData, { lastEventTimestamp: new Date(1) });

      sinon.assert.calledOnceWithExactly(
        automationsApi.getAutomatedEmailRecipientsByMessageIds,
        'helo',
        ['message-1'],
      );
      sinon.assert.calledOnceWithExactly(
        automationsApi.trackEmailDeliveredAndOpened,
        new Map([
          ['recipient-1', { deliveredAt: new Date(1), automationActionRevisionId: 'revision-1' }],
        ]),
      );
    });

    it('handles opened', async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const result = new EventProcessingResult();
      const fetchData: { lastEventTimestamp?: Date } = {};

      await processor.processBatch(
        [
          {
            type: 'opened',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
        ],
        result,
        fetchData,
      );

      assert.deepEqual(result, new EventProcessingResult({ opened: 1 }));
      assert.deepEqual(fetchData, { lastEventTimestamp: new Date(1) });

      sinon.assert.calledOnceWithExactly(
        automationsApi.trackEmailDeliveredAndOpened,
        new Map([
          ['recipient-1', { openedAt: new Date(1), automationActionRevisionId: 'revision-1' }],
        ]),
      );
    });

    it('handles a mix of events for several recipients', async function () {
      const automationsApi = buildAutomationsApi([
        buildRecipient({ id: 'recipient-1', messageId: 'message-1' }),
        buildRecipient({
          id: 'recipient-2',
          messageId: 'message-2',
          automationActionRevisionId: 'revision-2',
        }),
      ]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const result = new EventProcessingResult();
      const fetchData: { lastEventTimestamp?: Date } = {};

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
          {
            type: 'delivered',
            providerId: 'message-2',
            timestamp: new Date(2),
          },
          {
            type: 'opened',
            providerId: 'message-1',
            timestamp: new Date(3),
          },
        ],
        result,
        fetchData,
      );

      assert.deepEqual(result, new EventProcessingResult({ delivered: 2, opened: 1 }));
      assert.deepEqual(fetchData, { lastEventTimestamp: new Date(3) });

      sinon.assert.calledOnceWithExactly(
        automationsApi.trackEmailDeliveredAndOpened,
        new Map([
          [
            'recipient-1',
            {
              deliveredAt: new Date(1),
              openedAt: new Date(3),
              automationActionRevisionId: 'revision-1',
            },
          ],
          ['recipient-2', { deliveredAt: new Date(2), automationActionRevisionId: 'revision-2' }],
        ]),
      );
    });

    it('reports each opening recipient with its revision', async function () {
      const automationsApi = buildAutomationsApi([
        buildRecipient({
          id: 'recipient-1',
          messageId: 'message-1',
          automationActionRevisionId: 'revision-1',
        }),
        buildRecipient({
          id: 'recipient-2',
          messageId: 'message-2',
          automationActionRevisionId: 'revision-1',
        }),
        buildRecipient({
          id: 'recipient-3',
          messageId: 'message-3',
          automationActionRevisionId: 'revision-2',
        }),
      ]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });

      await processor.processBatch(
        [
          {
            type: 'opened',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
          {
            type: 'opened',
            providerId: 'message-2',
            timestamp: new Date(2),
          },
          {
            type: 'opened',
            providerId: 'message-3',
            timestamp: new Date(3),
          },
        ],
        new EventProcessingResult(),
        {},
      );

      const tracked = automationsApi.trackEmailDeliveredAndOpened.firstCall.args[0];
      assert.deepEqual(
        tracked,
        new Map([
          ['recipient-1', { openedAt: new Date(1), automationActionRevisionId: 'revision-1' }],
          ['recipient-2', { openedAt: new Date(2), automationActionRevisionId: 'revision-1' }],
          ['recipient-3', { openedAt: new Date(3), automationActionRevisionId: 'revision-2' }],
        ]),
      );
    });

    it('keeps the earliest timestamp when a recipient has several events of the same type', async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(3),
          },
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
          {
            type: 'opened',
            providerId: 'message-1',
            timestamp: new Date(4),
          },
          {
            type: 'opened',
            providerId: 'message-1',
            timestamp: new Date(2),
          },
        ],
        new EventProcessingResult(),
        {},
      );

      sinon.assert.calledOnceWithExactly(
        automationsApi.trackEmailDeliveredAndOpened,
        // A recipient that opens repeatedly is still one opener, reported
        // once at its earliest open.
        new Map([
          [
            'recipient-1',
            {
              deliveredAt: new Date(1),
              openedAt: new Date(2),
              automationActionRevisionId: 'revision-1',
            },
          ],
        ]),
      );
    });

    it('deduplicates provider ids before looking recipients up', async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
          {
            type: 'opened',
            providerId: 'message-1',
            timestamp: new Date(2),
          },
        ],
        new EventProcessingResult(),
        {},
      );

      sinon.assert.calledOnceWithExactly(
        automationsApi.getAutomatedEmailRecipientsByMessageIds,
        'mailgun',
        ['message-1'],
      );
    });

    it('counts events with no matching recipient as unprocessable', async function () {
      const automationsApi = buildAutomationsApi([]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const result = new EventProcessingResult();

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'unknown-message',
            timestamp: new Date(1),
          },
          {
            type: 'opened',
            providerId: 'unknown-message',
            timestamp: new Date(2),
          },
        ],
        result,
        {},
      );

      assert.deepEqual(result, new EventProcessingResult({ unprocessable: 2 }));
      sinon.assert.calledOnceWithExactly(automationsApi.trackEmailDeliveredAndOpened, new Map());
    });

    it(`doesn't handle other event types`, async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const result = new EventProcessingResult();
      const fetchData: { lastEventTimestamp?: Date } = {};

      await processor.processBatch(
        [
          {
            type: 'notstandard',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
        ],
        result,
        fetchData,
      );

      assert.deepEqual(result, new EventProcessingResult({ unhandled: 1 }));
      assert.deepEqual(fetchData, { lastEventTimestamp: new Date(1) });
      sinon.assert.calledOnceWithExactly(automationsApi.trackEmailDeliveredAndOpened, new Map());
    });

    it('merges into an existing result rather than replacing it', async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const result = new EventProcessingResult({ delivered: 2, opened: 1 });

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
        ],
        result,
        {},
      );

      assert.deepEqual(result, new EventProcessingResult({ delivered: 3, opened: 1 }));
    });

    it('advances lastEventTimestamp to the latest event', async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const fetchData = { lastEventTimestamp: new Date(2) };

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(5),
          },
          {
            type: 'opened',
            providerId: 'message-1',
            timestamp: new Date(3),
          },
        ],
        new EventProcessingResult(),
        fetchData,
      );

      assert.deepEqual(fetchData, { lastEventTimestamp: new Date(5) });
    });

    it(`doesn't move lastEventTimestamp backwards`, async function () {
      const automationsApi = buildAutomationsApi([buildRecipient()]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const fetchData = { lastEventTimestamp: new Date(10) };

      await processor.processBatch(
        [
          {
            type: 'delivered',
            providerId: 'message-1',
            timestamp: new Date(1),
          },
        ],
        new EventProcessingResult(),
        fetchData,
      );

      assert.deepEqual(fetchData, { lastEventTimestamp: new Date(10) });
    });

    it('handles an empty batch', async function () {
      const automationsApi = buildAutomationsApi([]);
      const processor = new AutomationEmailAnalyticsBatchProcessor({
        automationsApi,
        provider: 'mailgun',
      });
      const result = new EventProcessingResult();
      const fetchData: { lastEventTimestamp?: Date } = {};

      await processor.processBatch([], result, fetchData);

      assert.deepEqual(result, new EventProcessingResult());
      assert.deepEqual(fetchData, {});
      sinon.assert.notCalled(automationsApi.getAutomatedEmailRecipientsByMessageIds);
      sinon.assert.calledOnce(automationsApi.trackEmailDeliveredAndOpened);
    });
  });
});
