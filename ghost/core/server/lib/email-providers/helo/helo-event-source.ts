import type {
  EmailEventSource,
  FetchEventsResult,
  ProviderEmailEvent,
  ProviderEmailEventType,
} from '../events';
import {
  HELO_STREAM_TAGS,
  heloTags,
  type ActivityEvent,
  type EventType,
  type HeloApi,
  type PaginatedEventsResponse,
} from './helo-api';

/** Helo's largest page of events */
const EVENT_PAGE_LIMIT = 500;
/**
 * Helo pages each query newest first, so a fetch only makes progress when it finishes a slice of
 * its window. A slice starts at 5 minutes, which bounds how far a fetch runs past `maxEvents`,
 * and doubles after each slice that fit in one page, so a quiet window takes few requests.
 */
const FIRST_SLICE_MS = 5 * 60 * 1000;
/** Ghost's error column needs a code, which a bounce without an SMTP reply doesn't carry */
const FALLBACK_CODES = { permanent: 550, temporary: 450 } as const;
const MAXIMUM_MESSAGE_LENGTH = 2000;

const HELO_EVENT_TYPES: Readonly<Record<ProviderEmailEventType, EventType>> = {
  delivered: 'delivered',
  opened: 'opened',
  failed: 'bounced',
  unsubscribed: 'unsubscribed',
  complained: 'complained',
};

export type HeloEventSourceOptions = {
  api: HeloApi;
};

/**
 * Reads delivery events back from Helo's activity API. Helo returns a query's events newest
 * first, so the window is read in slices, oldest slice first, each paged to its end with Helo's
 * cursor. A fetch that stops early reports the end of its last finished slice as its safe cursor.
 */
export function createHeloEventSource({ api }: HeloEventSourceOptions): EmailEventSource {
  return {
    async fetchEvents({ stream, begin, end, types, maxEvents, signal, batchHandler }) {
      const config = api.getConfig();
      if (!config) {
        return { safeCursor: null, interrupted: false };
      }

      // Helo returns the events that carry every tag given: the stream's, and the site's own if
      // it has one, which tells apart sites sharing a channel
      const tags = heloTags([HELO_STREAM_TAGS[stream], config.tag]);
      const eventTypes = [...new Set(types.map((type) => HELO_EVENT_TYPES[type]))];

      // Like Mailgun's, a fetch stops at the time it started, and leaves later events to the next
      const finalEnd = new Date(Math.min(end.getTime(), Date.now()));
      let fetchedThrough = begin;
      let sliceMs = FIRST_SLICE_MS;
      let handedCount = 0;
      // A slice includes both of its ends, so the next starts at the instant the last ended
      let handedAtBoundary = new Set<string>();

      const stopped = (interrupted: boolean): FetchEventsResult => ({
        safeCursor: fetchedThrough,
        interrupted,
      });

      while (fetchedThrough < finalEnd) {
        const sliceBegin = fetchedThrough;
        const sliceEnd = new Date(Math.min(sliceBegin.getTime() + sliceMs, finalEnd.getTime()));
        const handedAtSliceEnd = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;

        do {
          if (signal?.aborted) {
            return stopped(true);
          }
          // Only a fetch that has finished a slice can stop partway through the next
          if (handedCount >= maxEvents && fetchedThrough > begin) {
            return stopped(false);
          }

          const page: PaginatedEventsResponse = await api.request(
            'email-provider-get-events',
            (helo, { channelId }) =>
              helo.activity.listEvents({
                channelId: channelId ?? undefined,
                startDate: sliceBegin.toISOString(),
                endDate: sliceEnd.toISOString(),
                tags,
                eventTypes,
                limit: EVENT_PAGE_LIMIT,
                cursor,
              }),
          );
          pages += 1;
          cursor = page.cursor;

          const events = page.results
            .filter((event) => !handedAtBoundary.has(event.eventId))
            .map(toProviderEvent)
            .filter((event): event is ProviderEmailEvent => event !== null);
          for (const event of events) {
            if (event.timestamp.getTime() === sliceEnd.getTime()) {
              handedAtSliceEnd.add(event.id);
            }
          }
          if (events.length > 0) {
            await batchHandler(events);
            handedCount += events.length;
          }
        } while (cursor);

        fetchedThrough = sliceEnd;
        handedAtBoundary = handedAtSliceEnd;
        sliceMs = pages === 1 ? sliceMs * 2 : FIRST_SLICE_MS;

        if (fetchedThrough < finalEnd && handedCount >= maxEvents) {
          return stopped(false);
        }
      }

      return { safeCursor: null, interrupted: false };
    },
  };
}

/** One Helo event as Ghost's analytics read it. Null for one Ghost has no use for */
export function toProviderEvent(event: ActivityEvent): ProviderEmailEvent | null {
  const type = providerEventType(event.eventType);
  // Helo writes one event per recipient. Without one, nothing can match it to a member
  const recipientEmail = event.recipients[0];
  const timestamp = new Date(event.timestamp);
  if (!type || !recipientEmail || Number.isNaN(timestamp.getTime())) {
    return null;
  }

  const emailId = event.metadata?.ghost_email_id;
  const common = {
    id: event.eventId,
    recipientEmail,
    emailId: typeof emailId === 'string' && emailId.length > 0 ? emailId : undefined,
    providerId: event.messageId,
    timestamp,
  };

  if (type !== 'failed') {
    return { ...common, type, error: null, suppressed: false };
  }

  const details = event.details ?? {};
  const severity = bounceSeverity(details.type);
  return {
    ...common,
    type,
    severity,
    error: bounceError(details.code, severity),
    // Helo writes this bounce for an address on its own or its mail server's suppression list
    suppressed: details.subType === 'Suppressed',
  };
}

function providerEventType(eventType: EventType): ProviderEmailEventType | null {
  const entry = Object.entries(HELO_EVENT_TYPES).find(([, heloType]) => heloType === eventType);
  return entry ? (entry[0] as ProviderEmailEventType) : null;
}

/**
 * Helo reports a bounce as `Hard` or `Soft`; its API documents `Permanent` and `Transient`. A
 * bounce of any other type is temporary, since a permanent one stops the member's email
 */
function bounceSeverity(type: unknown): 'permanent' | 'temporary' {
  return type === 'Hard' || type === 'Permanent' ? 'permanent' : 'temporary';
}

/**
 * The bounce's diagnostic, such as `smtp; 550 5.1.1 <jane@example.com>... User`, with its SMTP
 * reply code and enhanced status code. A simulated bounce's diagnostic holds neither
 */
export function bounceError(
  diagnostic: unknown,
  severity: 'permanent' | 'temporary',
): NonNullable<ProviderEmailEvent['error']> {
  const message =
    typeof diagnostic === 'string' && diagnostic.trim().length > 0
      ? diagnostic.trim().slice(0, MAXIMUM_MESSAGE_LENGTH)
      : `${severity === 'permanent' ? 'Permanent' : 'Temporary'} bounce`;
  const code = /(?<![\d.])([245]\d\d)(?![\d.])/.exec(message)?.[1];
  const enhancedCode = /(?<![\d.])([245]\.\d{1,3}\.\d{1,3})(?![\d.])/.exec(message)?.[1];
  return {
    code: code ? Number(code) : FALLBACK_CODES[severity],
    message,
    enhancedCode: enhancedCode ?? null,
  };
}
