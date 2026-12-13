import http from 'node:http';
import {
  FAKE_HELO_API_KEY,
  FAKE_HELO_CHANNEL_ID,
  FakeHeloServer,
  type HeloEvent,
} from '@/helpers/services/helo';
import { expect, test } from '@playwright/test';

type Body = Record<string, unknown>;

async function call(
  server: FakeHeloServer,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${FAKE_HELO_API_KEY}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Body };
}

/** A newsletter batch as Ghost sends it to a `delegated` channel */
function broadcast(recipients: string[], extra: Body = {}): Body {
  return {
    from: { email: 'noreply@example.com', name: 'Site' },
    template: {
      mode: 'simple',
      subject: 'Hello {{ name }}',
      html: '<p>Hi {{name}}, {{ missing }}</p>',
      text: 'Hi {{ name }}',
    },
    tags: ['bulk-email', 'site-1'],
    metadata: { ghost_email_id: 'email-1' },
    tracking: { opens: true },
    messages: recipients.map((email) => ({
      to: [{ email }],
      data: { name: `<b>${email}</b>` },
      headers: { 'List-Unsubscribe': `<http://site.test/unsubscribe/?uuid=${email}>` },
    })),
    ...extra,
  };
}

/** Pages the way Ghost does: newest first, passing back each page's cursor */
async function fetchAllEvents(server: FakeHeloServer, query: Record<string, string>) {
  const events: HeloEvent[] = [];
  let cursor: string | undefined;
  for (let pages = 0; pages < 100; pages++) {
    const search = new URLSearchParams({ ...query, ...(cursor ? { cursor } : {}) });
    const { body } = await call(server, 'GET', `/activity/events?${search}`);
    events.push(...(body.results as HeloEvent[]));
    cursor = body.cursor as string | undefined;
    if (!cursor) {
      return events;
    }
  }
  throw new Error('Paging did not end');
}

test.describe('Fake Helo - API', () => {
  let server: FakeHeloServer;

  test.beforeEach(async () => {
    server = new FakeHeloServer({ mailpitUrl: 'http://127.0.0.1:1' });
    await server.start();
  });

  test.afterEach(async () => {
    await server.stop();
  });

  test('renders each broadcast message with simple templating, leaving unknown keys', async () => {
    const { status, body } = await call(
      server,
      'POST',
      '/send/broadcast',
      broadcast(['a@example.com']),
    );

    expect(status).toBe(200);
    expect(body).toMatchObject({ status: 'accepted', broadcastId: expect.any(String) });
    expect(server.messages).toMatchObject([
      {
        to: 'a@example.com',
        subject: 'Hello <b>a@example.com</b>',
        html: '<p>Hi <b>a@example.com</b>, {{ missing }}</p>',
        broadcastId: body.broadcastId,
        tags: ['bulk-email', 'site-1'],
        metadata: { ghost_email_id: 'email-1' },
      },
    ]);
  });

  test('gives every recipient a distinct Message-Id', async () => {
    await call(server, 'POST', '/send/broadcast', broadcast(['a@example.com', 'b@example.com']));

    const [first, second] = server.messages;
    expect(first.id).not.toBe(second.id);
  });

  test('refuses an unknown or missing template mode, and object data', async () => {
    const unknownMode = broadcast(['a@example.com']);
    (unknownMode.template as Body).mode = null;
    const objectData = broadcast(['a@example.com']);
    (objectData.messages as Body[])[0].data = { name: { first: 'Ada' } };

    expect((await call(server, 'POST', '/send/broadcast', unknownMode)).body).toMatchObject({
      status: 400,
      code: 'invalid_json',
    });
    expect((await call(server, 'POST', '/send/broadcast', objectData)).body).toMatchObject({
      status: 422,
      code: 'validation_failed',
    });
    expect(server.messages).toEqual([]);
  });

  test('refuses a delegated marketing message without one recipient and one unsubscribe URL', async () => {
    const twoRecipients = broadcast(['a@example.com']);
    (twoRecipients.messages as Body[])[0].to = [
      { email: 'a@example.com' },
      { email: 'b@example.com' },
    ];
    const noUnsubscribe = broadcast(['a@example.com']);
    (noUnsubscribe.messages as Body[])[0].headers = {};

    expect((await call(server, 'POST', '/send/broadcast', twoRecipients)).status).toBe(422);
    expect((await call(server, 'POST', '/send/broadcast', noUnsubscribe)).status).toBe(422);
    expect(server.messages).toEqual([]);
  });

  test('rewrites List-Unsubscribe to a proxy that forwards a one-click POST to Ghost', async () => {
    const requests: { method?: string; url?: string; host?: string; body: string }[] = [];
    const site = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, host: req.headers.host, body });
        res.writeHead(201).end();
      });
    });
    await new Promise<void>((resolve) => {
      site.listen(0, '127.0.0.1', resolve);
    });
    const { port } = site.address() as { port: number };

    try {
      server.configure({ forwardHost: '127.0.0.1' });
      const send = broadcast(['a@example.com']);
      (send.messages as Body[])[0].headers = {
        'List-Unsubscribe': `<http://site.test:${port}/unsubscribe/?uuid=a&newsletter=n>`,
      };
      await call(server, 'POST', '/send/broadcast', send);

      const [message] = server.messages;
      const proxy = /^<(.+)>$/.exec(message.headers['List-Unsubscribe'])?.[1] ?? '';
      expect(proxy).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${server.port}/u/`));
      expect(message.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
      expect(message.unsubscribeUrl).toBe(
        `http://site.test:${port}/unsubscribe/?uuid=a&newsletter=n`,
      );

      const redirect = await fetch(proxy, { redirect: 'manual' });
      expect(redirect.headers.get('location')).toBe(message.unsubscribeUrl);

      expect((await fetch(proxy, { method: 'POST' })).status).toBe(200);
      expect(requests).toEqual([
        {
          method: 'POST',
          url: '/unsubscribe/?uuid=a&newsletter=n',
          host: `site.test:${port}`,
          body: 'List-Unsubscribe=One-Click',
        },
      ]);
      expect(server.unsubscribes).toEqual([{ url: message.unsubscribeUrl, status: 201 }]);
    } finally {
      site.close();
    }
  });

  test('replays an idempotency key for the same body and refuses it for another', async () => {
    const headers = { 'X-Helo-Idempotency-Key': 'batch-1' };
    const first = await call(
      server,
      'POST',
      '/send/broadcast',
      broadcast(['a@example.com']),
      headers,
    );
    const replay = await call(
      server,
      'POST',
      '/send/broadcast',
      broadcast(['a@example.com']),
      headers,
    );
    const changed = await call(
      server,
      'POST',
      '/send/broadcast',
      broadcast(['b@example.com']),
      headers,
    );

    expect(replay.body).toEqual(first.body);
    expect(changed.status).toBe(409);
    expect(server.messages).toHaveLength(1);
  });

  test('drops a suppressed broadcast recipient and refuses a suppressed single message', async () => {
    server.suppress('a@example.com', 'bounce');

    const { body } = await call(
      server,
      'POST',
      '/send/broadcast',
      broadcast(['a@example.com', 'b@example.com']),
    );
    const single = await call(server, 'POST', '/send/transactional', {
      from: { email: 'noreply@example.com' },
      to: [{ email: 'a@example.com' }],
      subject: 'Gift',
      html: '<p>Gift</p>',
    });

    expect(server.messages.map((message) => message.to)).toEqual(['b@example.com']);
    expect(single.body).toMatchObject({ status: 422, code: 'recipients_suppressed' });
    const id = body.broadcastId as string;
    expect((await call(server, 'GET', `/broadcasts/${id}`)).body).toMatchObject({
      status: 'completed',
      messages: 2,
    });
    expect((await call(server, 'GET', `/broadcasts/${id}/suppressions`)).body).toEqual({
      totalCount: 1,
      results: ['a@example.com'],
    });
    expect((await call(server, 'GET', `/broadcasts/${id}/failures`)).body).toMatchObject({
      totalCount: 1,
      results: [{ messageIndex: 0, errorCode: 'recipients_suppressed' }],
    });
    expect((await call(server, 'GET', '/broadcasts/unknown')).status).toBe(404);
  });

  test('removes a bounce but keeps a complaint, per mail type', async () => {
    server.suppress('a@example.com', 'bounce');
    server.suppress('b@example.com', 'complaint');
    const remove = (mailType: string) =>
      call(server, 'POST', '/suppressions/remove', {
        channelId: FAKE_HELO_CHANNEL_ID,
        mailType,
        emails: ['a@example.com', 'b@example.com', 'c@example.com'],
      });

    expect((await remove('broadcast')).body.results).toEqual([
      { email: 'a@example.com', success: true },
      {
        email: 'b@example.com',
        success: false,
        message: 'Suppressions due to spam complaints cannot be removed',
      },
      { email: 'c@example.com', success: false, message: 'Recipient is not suppressed' },
    ]);
    expect(server.suppression('a@example.com', 'transactional')).toBe('bounce');
    const listed = await call(
      server,
      'GET',
      `/suppressions?channelId=${FAKE_HELO_CHANNEL_ID}&mailType=broadcast&email=b@example.com`,
    );
    expect(listed.body).toMatchObject({ totalCount: 1, results: [{ reason: 'complaint' }] });
  });

  test('pages events newest first with a cursor, filtered by tag and type', async () => {
    const recipients = Array.from({ length: 7 }, (_, index) => `member${index}@example.com`);
    const startDate = new Date(Date.now() - 1000).toISOString();
    await call(server, 'POST', '/send/broadcast', broadcast(recipients));

    const events = await fetchAllEvents(server, {
      startDate,
      limit: '3',
      tags: 'bulk-email,site-1',
      eventTypes: 'delivered,opened,bounced',
    });

    expect(events).toHaveLength(7);
    expect([...events.map((event) => event.recipients[0])].sort()).toEqual(recipients);
    expect(
      events.every(
        (event, index) =>
          index === 0 || Date.parse(events[index - 1].timestamp) >= Date.parse(event.timestamp),
      ),
    ).toBe(true);
    expect(events[0]).toMatchObject({
      channelId: FAKE_HELO_CHANNEL_ID,
      eventType: 'delivered',
      metadata: { ghost_email_id: 'email-1' },
    });
    expect(await fetchAllEvents(server, { startDate, tags: 'other-site' })).toEqual([]);
    expect(await fetchAllEvents(server, { startDate, eventTypes: 'opened' })).toEqual([]);
    expect((await call(server, 'GET', '/activity/events?after=1')).status).toBe(400);
  });

  test('hides opens until their time', async () => {
    server.configure({ openedRate: 1, minOpenDelaySeconds: 1, maxOpenDelaySeconds: 1 });
    await call(server, 'POST', '/send/broadcast', broadcast(['a@example.com']));

    expect((await fetchAllEvents(server, {})).map((event) => event.eventType)).toEqual([
      'delivered',
    ]);
    await new Promise((resolve) => {
      setTimeout(resolve, 1100);
    });
    expect((await fetchAllEvents(server, {})).map((event) => event.eventType)).toEqual([
      'opened',
      'delivered',
    ]);
  });

  test('hard-bounces and suppresses a recipient at the configured rate', async () => {
    server.configure({ bouncedRate: 1 });
    await call(server, 'POST', '/send/broadcast', broadcast(['a@example.com']));

    expect(server.events).toMatchObject([{ eventType: 'bounced', details: { type: 'Hard' } }]);
    expect(server.suppression('a@example.com', 'broadcast')).toBe('bounce');
  });

  test('fails send requests at the configured rate, and requires an API key', async () => {
    server.configure({ sendFailureRate: 1 });

    expect(
      (await call(server, 'POST', '/send/broadcast', broadcast(['a@example.com']))).status,
    ).toBe(503);
    expect((await call(server, 'GET', '/channels', undefined, { Authorization: '' })).status).toBe(
      401,
    );
    expect(server.messages).toEqual([]);
  });

  test("reports the channel's unsubscribe mode", async () => {
    server.configure({ unsubscribeMode: 'helo' });

    expect((await call(server, 'GET', '/channels')).body).toMatchObject({
      totalCount: 1,
      results: [{ id: FAKE_HELO_CHANNEL_ID }],
    });
    expect((await call(server, 'GET', `/channels/${FAKE_HELO_CHANNEL_ID}`)).body).toMatchObject({
      unsubscribeMode: 'helo',
    });
  });
});
