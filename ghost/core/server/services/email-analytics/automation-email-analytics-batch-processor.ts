import type { EmailProviderName } from '../../lib/email-providers/provider';
import type {
  AutomatedEmailRecipientByMessageId,
  AutomatedEmailRecipientTrackingData,
} from '../automations/automations-repository-2';
import type * as automationsApi from '../automations/automations-api';
import type { BatchEventProcessor } from './batch-event-processor';
import { EventProcessingResult } from './event-processing-result';

type AutomationsApi = {
  getAutomatedEmailRecipientsByMessageIds: typeof automationsApi.getAutomatedEmailRecipientsByMessageIds;
  trackEmailDeliveredAndOpened: typeof automationsApi.trackEmailDeliveredAndOpened;
};

type EmailAnalyticsEvent = {
  type: string;
  providerId: string;
  timestamp: Date;
};

const getProviderMessageIds = (events: Iterable<EmailAnalyticsEvent>): Set<string> => {
  const result = new Set<string>();
  for (const { providerId } of events) {
    result.add(providerId);
  }
  return result;
};

const getAutomatedEmailRecipientsByMessageId = (
  automatedEmailRecipients: Iterable<AutomatedEmailRecipientByMessageId>,
): Map<string, AutomatedEmailRecipientByMessageId> => {
  const result = new Map<string, AutomatedEmailRecipientByMessageId>();
  for (const automatedEmailRecipient of automatedEmailRecipients) {
    result.set(automatedEmailRecipient.messageId, automatedEmailRecipient);
  }
  return result;
};

const trackEarliest = (
  map: Map<string, AutomatedEmailRecipientTrackingData>,
  recipient: AutomatedEmailRecipientByMessageId,
  field: 'deliveredAt' | 'openedAt',
  timestamp: Date,
): void => {
  const events = map.get(recipient.id) ?? {
    automationActionRevisionId: recipient.automationActionRevisionId,
  };
  const existing = events[field];
  if (!existing || timestamp < existing) {
    events[field] = timestamp;
  }
  map.set(recipient.id, events);
};

export class AutomationEmailAnalyticsBatchProcessor implements BatchEventProcessor {
  #automationsApi;
  #provider;

  /** @param provider The provider whose events this processes, and whose message ids they carry */
  constructor({
    automationsApi,
    provider,
  }: {
    automationsApi: AutomationsApi;
    provider: EmailProviderName;
  }) {
    this.#automationsApi = automationsApi;
    this.#provider = provider;
  }

  async processBatch(
    events: ReadonlyArray<EmailAnalyticsEvent>,
    result: EventProcessingResult,
    fetchData: { lastEventTimestamp?: Date },
  ): Promise<void> {
    const providerMessageIds = getProviderMessageIds(events);

    const automatedEmailRecipients = providerMessageIds.size
      ? await this.#automationsApi.getAutomatedEmailRecipientsByMessageIds(
          this.#provider,
          Array.from(providerMessageIds),
        )
      : [];
    const automatedEmailRecipientsByMessageId =
      getAutomatedEmailRecipientsByMessageId(automatedEmailRecipients);

    const eventsByAutomatedEmailRecipientId = new Map<
      string,
      AutomatedEmailRecipientTrackingData
    >();

    for (const event of events) {
      if (!fetchData.lastEventTimestamp || event.timestamp > fetchData.lastEventTimestamp) {
        fetchData.lastEventTimestamp = event.timestamp;
      }

      let eventResult: EventProcessingResult;

      const getRecipient = () => automatedEmailRecipientsByMessageId.get(event.providerId);

      switch (event.type) {
        case 'delivered': {
          const recipient = getRecipient();
          if (recipient) {
            trackEarliest(
              eventsByAutomatedEmailRecipientId,
              recipient,
              'deliveredAt',
              event.timestamp,
            );
            eventResult = new EventProcessingResult({ delivered: 1 });
          } else {
            eventResult = new EventProcessingResult({ unprocessable: 1 });
          }
          break;
        }
        case 'opened': {
          const recipient = getRecipient();
          if (recipient) {
            trackEarliest(
              eventsByAutomatedEmailRecipientId,
              recipient,
              'openedAt',
              event.timestamp,
            );
            eventResult = new EventProcessingResult({ opened: 1 });
          } else {
            eventResult = new EventProcessingResult({ unprocessable: 1 });
          }
          break;
        }
        default:
          eventResult = new EventProcessingResult({ unhandled: 1 });
          break;
      }

      result.merge(eventResult);
    }

    await this.#automationsApi.trackEmailDeliveredAndOpened(eventsByAutomatedEmailRecipientId);
  }
}
