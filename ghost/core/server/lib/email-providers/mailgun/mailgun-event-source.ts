import { normalizeMailgunMessageId } from '../../mailgun/mailgun-message-id';
import type { EmailEventSource, ProviderEmailEvent, ProviderEmailEventType } from '../events';
import { mailgunTags, type MailgunClientEvent, type MailgunProviderOptions } from './mailgun-api';

const EVENT_PAGE_LIMIT = 300;
/**
 * Mailgun's codes for a send it dropped because the address previously bounced (605) or
 * complained (607). An unsubscribed address (606) is left out: Ghost tracks unsubscribes itself,
 * and suppressing it would stop all of the member's email
 */
const SUPPRESSED_DELIVERY_CODES = new Set([605, 607]);

/** Reads delivery events back from Mailgun's events API, oldest first, through `MailgunClient` */
export function createMailgunEventSource(
  options: Pick<MailgunProviderOptions, 'mailgunClient' | 'config'>,
): EmailEventSource {
  return {
    async fetchEvents({ stream, begin, end, types, maxEvents, signal, batchHandler }) {
      const result = await options.mailgunClient.fetchEvents(
        {
          limit: EVENT_PAGE_LIMIT,
          event: types.join(' OR '),
          tags: mailgunTags(options.config, stream).join(' AND '),
          begin: begin.getTime() / 1000,
          end: end.getTime() / 1000,
          ascending: 'yes',
        },
        (events) => batchHandler(events.map(toProviderEvent)),
        { maxEvents, signal },
      );

      return {
        safeCursor: result?.safeCursor ?? null,
        interrupted: result?.interrupted ?? false,
      };
    },
  };
}

function toProviderEvent(event: MailgunClientEvent): ProviderEmailEvent {
  return {
    id: event.id,
    type: event.type as ProviderEmailEventType,
    ...(event.severity ? { severity: event.severity } : {}),
    recipientEmail: event.recipientEmail,
    emailId: event.emailId,
    // Mailgun's Message-Id header can carry angle brackets, which the ids sends return don't
    providerId:
      typeof event.providerId === 'string' ? normalizeMailgunMessageId(event.providerId) : null,
    timestamp: event.timestamp,
    error: event.error,
    suppressed: event.error !== null && SUPPRESSED_DELIVERY_CODES.has(event.error.code),
  };
}
