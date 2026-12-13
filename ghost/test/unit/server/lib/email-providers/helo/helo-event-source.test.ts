import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sinon from 'sinon';
import type {
  FetchEventsOptions,
  FetchEventsResult,
  ProviderEmailEvent,
} from '../../../../../../core/server/lib/email-providers/events';
import {
  bounceError,
  toProviderEvent,
} from '../../../../../../core/server/lib/email-providers/helo/helo-event-source';
import {
  HELO_CHANNEL_ID,
  createHeloHarness,
  type HeloActivityEvent,
  type HeloHarness,
} from './helo-harness';

/** Events captured from Helo's sandbox, redacted, and ones built from helo-activity's source */
const FIXTURES = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'activity-events.json'), 'utf8'),
) as Record<'captured' | 'constructed', Record<string, HeloActivityEvent>>;
const { captured, constructed } = FIXTURES;

const NOW = new Date('2026-12-13T06:00:00.000Z');
const minutesBeforeNow = (minutes: number) => new Date(NOW.getTime() - minutes * 60 * 1000);

describe('Helo event source', function () {
  let harness: HeloHarness | null = null;

  const setup = (options: Partial<Parameters<typeof createHeloHarness>[0]> = {}) => {
    harness = createHeloHarness({ configured: true, ...options });
    return harness;
  };

  beforeEach(function () {
    sinon.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });

  afterEach(async function () {
    await harness?.close();
    harness = null;
    sinon.restore();
  });

  /** Fetches newsletter events of every type from the last hour, unless the query says otherwise */
  const fetchAll = async (
    { provider }: HeloHarness,
    query: Partial<Omit<FetchEventsOptions, 'batchHandler'>> & {
      onBatch?: (events: ProviderEmailEvent[]) => void;
    } = {},
  ): Promise<{ handed: ProviderEmailEvent[]; batches: number; result: FetchEventsResult }> => {
    const handed: ProviderEmailEvent[] = [];
    let batches = 0;
    const { onBatch, ...options } = query;
    const result = await provider.events.fetchEvents({
      stream: 'newsletters',
      begin: minutesBeforeNow(60),
      end: NOW,
      types: ['delivered', 'opened', 'failed', 'unsubscribed', 'complained'],
      maxEvents: Infinity,
      ...options,
      batchHandler: async (events) => {
        handed.push(...events);
        batches += 1;
        onBatch?.(events);
      },
    });
    return { handed, batches, result };
  };

  /** A delivered newsletter event at this time */
  const delivered = (index: number, timestamp: Date): HeloActivityEvent => ({
    ...captured.newsletterDelivered,
    eventId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    recipients: [`member-${index}@example.com`],
    timestamp: timestamp.toISOString(),
  });

  describe('normalizing an event', function () {
    const newsletter = {
      emailId: 'capture-email-1',
      error: null,
      suppressed: false,
    };

    for (const [name, event, expected] of [
      [
        'a delivered newsletter',
        captured.newsletterDelivered,
        {
          ...newsletter,
          id: '5b203a25-7290-53f9-a3bb-4939941e7775',
          type: 'delivered',
          recipientEmail: 'member@example.com',
          providerId: '01a26d9a-20e4-7c2d-8677-27f0187a9d91',
          timestamp: new Date('2026-12-13T04:12:28.922Z'),
        },
      ],
      [
        'an opened newsletter',
        captured.newsletterOpened,
        {
          ...newsletter,
          id: 'd5aecde2-75bd-4182-89bc-466af762968e',
          type: 'opened',
          recipientEmail: 'member@example.com',
          providerId: '01a26d9a-20e4-7c2d-8677-27f0187a9d91',
          timestamp: new Date('2026-12-13T04:12:48.981Z'),
        },
      ],
      [
        'a simulated hard bounce, with no SMTP code',
        captured.newsletterSimulatedHardBounce,
        {
          ...newsletter,
          id: 'b9526d93-f2a6-45f4-b995-2947c0bba3c6',
          type: 'failed',
          severity: 'permanent',
          recipientEmail: 'hard@bounce-test.helohq.com',
          providerId: '01a26d9a-20e4-7bb8-b118-f1fe901f2642',
          timestamp: new Date('2026-12-13T04:12:32.879Z'),
          error: { code: 550, message: 'simulated bounce', enhancedCode: null },
        },
      ],
      [
        'a hard bounce with an SMTP diagnostic',
        constructed.newsletterHardBounce,
        {
          ...newsletter,
          id: '7c1e0f4a-1b2c-5d3e-8f40-000000000001',
          type: 'failed',
          severity: 'permanent',
          recipientEmail: 'jane@example.com',
          providerId: '01a26d9a-20e4-7000-8000-000000000001',
          timestamp: new Date('2026-12-13T04:12:33.120Z'),
          error: {
            code: 550,
            message: 'smtp; 550 5.1.1 <jane@example.com>... User unknown',
            enhancedCode: '5.1.1',
          },
        },
      ],
      [
        'a simulated soft bounce',
        constructed.newsletterSimulatedSoftBounce,
        {
          ...newsletter,
          id: '7c1e0f4a-1b2c-5d3e-8f40-000000000002',
          type: 'failed',
          severity: 'temporary',
          recipientEmail: 'soft@bounce-test.helohq.com',
          providerId: '01a26d9a-20e4-7000-8000-000000000002',
          timestamp: new Date('2026-12-13T04:12:33.500Z'),
          error: { code: 450, message: 'simulated bounce', enhancedCode: null },
        },
      ],
      [
        'a bounce from a suppression list',
        constructed.newsletterSuppressedBounce,
        {
          ...newsletter,
          id: '7c1e0f4a-1b2c-5d3e-8f40-000000000003',
          type: 'failed',
          severity: 'permanent',
          recipientEmail: 'hard+suppressed@bounce-test.helohq.com',
          providerId: '01a26d9a-20e4-7000-8000-000000000003',
          timestamp: new Date('2026-12-13T04:12:34.000Z'),
          error: { code: 550, message: 'simulated bounce', enhancedCode: null },
          suppressed: true,
        },
      ],
      [
        'a complaint',
        constructed.newsletterComplained,
        {
          ...newsletter,
          id: '7c1e0f4a-1b2c-5d3e-8f40-000000000004',
          type: 'complained',
          recipientEmail: 'member@example.com',
          providerId: '01a26d9a-20e4-7c2d-8677-27f0187a9d91',
          timestamp: new Date('2026-12-13T04:20:00.000Z'),
        },
      ],
      [
        'a delivered automation email, which carries no email id',
        captured.automationDelivered,
        {
          id: '6f6385e2-9254-568b-a234-ff684ca79bb8',
          type: 'delivered',
          recipientEmail: 'member@example.com',
          emailId: undefined,
          providerId: '01a26d9a-f55b-7731-abc0-8528d5c31b24',
          timestamp: new Date('2026-12-13T04:13:22.687Z'),
          error: null,
          suppressed: false,
        },
      ],
      [
        'a delivered gift email',
        captured.giftDelivered,
        {
          id: '0e6dbabf-481d-5f47-a61d-8f37b5d0f27e',
          type: 'delivered',
          recipientEmail: 'member@example.com',
          emailId: undefined,
          providerId: '01a26d9a-f6ba-7dcf-b118-8e81c84efaf9',
          timestamp: new Date('2026-12-13T04:13:23.044Z'),
          error: null,
          suppressed: false,
        },
      ],
    ] as const) {
      it(`normalizes ${name}`, function () {
        assert.deepEqual(toProviderEvent(event), expected);
      });
    }

    it('leaves out an event Ghost has no use for, or one with no recipient', function () {
      assert.equal(toProviderEvent({ ...captured.newsletterOpened, eventType: 'clicked' }), null);
      assert.equal(toProviderEvent({ ...captured.newsletterOpened, recipients: [] }), null);
    });

    it('treats a bounce of a type it doesn’t know as temporary', function () {
      const event = toProviderEvent({
        ...constructed.newsletterHardBounce,
        details: { type: 'Undetermined', code: 'smtp; 554 5.7.1 rejected' },
      });

      assert.equal(event?.severity, 'temporary');
      assert.equal(event?.error?.code, 554);
    });
  });

  describe('reading a bounce diagnostic', function () {
    for (const [diagnostic, severity, code, enhancedCode] of [
      ['smtp; 550 5.1.1 <jane@example.com>... User unknown', 'permanent', 550, '5.1.1'],
      ['421 4.7.0 Try again later', 'temporary', 421, '4.7.0'],
      ['smtp; 552-5.2.2 The mailbox is full', 'temporary', 552, '5.2.2'],
      ['simulated bounce', 'permanent', 550, null],
      ['simulated bounce', 'temporary', 450, null],
      ['connection to 192.168.1.250 timed out', 'temporary', 450, null],
    ] as const) {
      it(`reads "${diagnostic}" as a ${severity} bounce`, function () {
        assert.deepEqual(bounceError(diagnostic, severity), {
          code,
          message: diagnostic,
          enhancedCode,
        });
      });
    }

    it('describes a bounce without a diagnostic, and shortens a long one', function () {
      assert.equal(bounceError(undefined, 'permanent').message, 'Permanent bounce');
      assert.equal(bounceError(`550 ${'x'.repeat(3000)}`, 'permanent').message.length, 2000);
    });
  });

  describe('fetching events', function () {
    it('asks Helo for the stream’s events of the requested types, and never sends `after`', async function () {
      const helo = setup();

      await fetchAll(helo, {
        begin: minutesBeforeNow(4),
        end: minutesBeforeNow(1),
        types: ['failed', 'opened'],
      });

      const [query] = helo.eventRequests();
      assert.deepEqual(Object.fromEntries(query), {
        channelId: HELO_CHANNEL_ID,
        startDate: minutesBeforeNow(4).toISOString(),
        endDate: minutesBeforeNow(1).toISOString(),
        tags: 'bulk-email',
        eventTypes: 'bounced,opened',
        limit: '500',
      });
    });

    it('hands over the captured newsletter events, and no other stream’s', async function () {
      const helo = setup();
      helo.publishHeloEvents([...Object.values(captured), ...Object.values(constructed)]);

      const { handed } = await fetchAll(helo, { begin: new Date('2026-12-13T04:00:00.000Z') });

      assert.deepEqual(
        handed.map(({ id }) => id).toSorted(),
        [
          captured.newsletterDelivered,
          captured.newsletterOpened,
          captured.newsletterSimulatedHardBounce,
          ...Object.values(constructed),
        ]
          .map(({ eventId }) => eventId)
          .toSorted(),
      );
    });

    it('queries the stream and the site’s own tag, for a channel shared by sites', async function () {
      const helo = setup({ tag: 'site 1234' });
      const tagged = (event: HeloActivityEvent, siteTag: string) => ({
        ...event,
        timestamp: minutesBeforeNow(10).toISOString(),
        tags: [...(event.tags ?? []), siteTag],
      });
      helo.publishHeloEvents([
        tagged(captured.newsletterDelivered, 'site-1234'),
        tagged(captured.automationDelivered, 'site-1234'),
        tagged(captured.newsletterOpened, 'site-5678'),
      ]);

      const { handed } = await fetchAll(helo);

      assert.equal(helo.eventRequests()[0].get('tags'), 'bulk-email,site-1234');
      assert.deepEqual(
        handed.map(({ id }) => id),
        [captured.newsletterDelivered.eventId],
      );
    });

    it('pages through events that share a timestamp across a page boundary', async function () {
      const helo = setup();
      const tied = Array.from({ length: 501 }, (_, index) =>
        delivered(index, minutesBeforeNow(30)),
      );
      helo.publishHeloEvents(tied);

      const { handed } = await fetchAll(helo, {
        begin: minutesBeforeNow(32),
        end: minutesBeforeNow(28),
      });

      assert.deepEqual(
        handed.map(({ id }) => id).toSorted(),
        tied.map(({ eventId }) => eventId).toSorted(),
      );
      // Helo gives a cursor after any page holding fewer than every matching event, so the last
      // page is an empty one
      assert.deepEqual(
        helo.eventRequests().map((query) => query.has('cursor')),
        [false, true, true],
      );
    });

    it('reads a quiet window in slices that double, oldest first', async function () {
      const helo = setup();

      const { result } = await fetchAll(helo);

      assert.deepEqual(
        helo.eventRequests().map((query) => [query.get('startDate'), query.get('endDate')]),
        [
          [minutesBeforeNow(60), minutesBeforeNow(55)],
          [minutesBeforeNow(55), minutesBeforeNow(45)],
          [minutesBeforeNow(45), minutesBeforeNow(25)],
          [minutesBeforeNow(25), NOW],
        ].map((slice) => slice.map((date) => date.toISOString())),
      );
      assert.deepEqual(result, { safeCursor: null, interrupted: false });
    });

    it('hands over an event at the end of a slice once', async function () {
      const helo = setup();
      const atBoundary = delivered(1, minutesBeforeNow(55));
      helo.publishHeloEvents([atBoundary]);

      const { handed } = await fetchAll(helo);

      assert.deepEqual(
        handed.map(({ id }) => id),
        [atBoundary.eventId],
      );
    });

    it('finishes its first slice past maxEvents, so every fetch makes progress', async function () {
      const helo = setup();
      helo.publishHeloEvents([1, 2, 3].map((index) => delivered(index, minutesBeforeNow(58))));

      const { handed, result } = await fetchAll(helo, { maxEvents: 1 });

      assert.equal(handed.length, 3);
      assert.deepEqual(result, { safeCursor: minutesBeforeNow(55), interrupted: false });
    });

    it('stops partway through a later slice at maxEvents, and misses nothing on resuming', async function () {
      const helo = setup();
      const first = delivered(0, minutesBeforeNow(58));
      const later = Array.from({ length: 501 }, (_, index) =>
        delivered(index + 1, minutesBeforeNow(50)),
      );
      helo.publishHeloEvents([first, ...later]);

      const stopped = await fetchAll(helo, { maxEvents: 2 });
      assert.deepEqual(stopped.result, { safeCursor: minutesBeforeNow(55), interrupted: false });
      assert.equal(stopped.handed.length, 501);

      const resumed = await fetchAll(helo, { begin: minutesBeforeNow(55) });
      assert.deepEqual(
        [...new Set([...stopped.handed, ...resumed.handed].map(({ id }) => id))].toSorted(),
        [first, ...later].map(({ eventId }) => eventId).toSorted(),
      );
    });

    it('stops at the next page when its signal is aborted, at the end of its last finished slice', async function () {
      const helo = setup();
      helo.publishHeloEvents([
        delivered(1, minutesBeforeNow(58)),
        ...Array.from({ length: 501 }, (_, index) => delivered(index + 2, minutesBeforeNow(50))),
      ]);
      const controller = new AbortController();

      const { handed, result } = await fetchAll(helo, {
        signal: controller.signal,
        onBatch: (events) => {
          if (events.length === 500) {
            controller.abort();
          }
        },
      });

      assert.equal(handed.length, 501);
      assert.deepEqual(result, { safeCursor: minutesBeforeNow(55), interrupted: true });
    });

    it('leaves events after the fetch started to the next fetch', async function () {
      const helo = setup();
      helo.publishHeloEvents([
        delivered(1, minutesBeforeNow(1)),
        delivered(2, new Date(NOW.getTime() + 60 * 1000)),
      ]);

      const { handed } = await fetchAll(helo, { end: new Date(NOW.getTime() + 10 * 60 * 1000) });

      assert.deepEqual(
        handed.map(({ recipientEmail }) => recipientEmail),
        ['member-1@example.com'],
      );
      assert.equal(helo.eventRequests().at(-1)?.get('endDate'), NOW.toISOString());
    });
  });
});
