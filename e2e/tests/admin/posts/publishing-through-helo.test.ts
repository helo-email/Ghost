import { APIRequestContext, Page } from '@playwright/test';
import { type HeloTestService } from '@/helpers/services/helo';
import { PostAnalyticsNewsletterPage, PostEditorPage } from '@/admin-pages';
import { createMemberFactory, createPostFactory } from '@/data-factory';
import { expect, test } from '@/helpers/playwright';

/**
 * A newsletter sent through Helo, from the publish flow to the counts in
 * Admin, against the fake Helo API. The sending, unsubscribe and analytics
 * paths each have unit and integration tests; this proves they meet.
 */

interface ApiMember {
  id: string;
  uuid: string;
  email: string;
  newsletters: { id: string }[];
}

async function createNewsletter(request: APIRequestContext, name: string): Promise<string> {
  const response = await request.post('/ghost/api/admin/newsletters/', {
    data: { newsletters: [{ name }] },
  });
  expect(response.status()).toBe(201);
  const {
    newsletters: [newsletter],
  } = await response.json();
  return newsletter.id;
}

async function getNewsletterIds(request: APIRequestContext): Promise<string[]> {
  const response = await request.get('/ghost/api/admin/newsletters/?status=active&limit=all');
  expect(response.status()).toBe(200);
  const { newsletters } = await response.json();
  return newsletters.map((newsletter: { id: string }) => newsletter.id);
}

async function readMember(request: APIRequestContext, id: string): Promise<ApiMember> {
  const response = await request.get(`/ghost/api/admin/members/${id}/`);
  expect(response.status()).toBe(200);
  const {
    members: [member],
  } = await response.json();
  return member;
}

async function readEmail(page: Page, postId: string) {
  const response = await page.request.get(
    `/ghost/api/admin/posts/${postId}/?include=email,newsletter`,
  );
  expect(response.status()).toBe(200);
  const {
    posts: [post],
  } = await response.json();
  return post;
}

/** The one URL in a `List-Unsubscribe` header such as `<https://…>` */
function headerUrl(value: string): string {
  const match = /^<([^>]+)>$/.exec(value);
  expect(match, `List-Unsubscribe is "${value}"`).not.toBeNull();
  return match![1];
}

function enabled(helo: HeloTestService | undefined): HeloTestService {
  if (!helo) {
    throw new Error('Helo is not enabled');
  }
  return helo;
}

test.describe('Ghost Admin - Publishing through Helo', () => {
  // Admin offers email only while `mailgunIsConfigured`, until public config
  // gains a provider-neutral flag (plan 4.2), so Mailgun is configured too, as
  // on a site moving to Helo. Helo is the provider that sends.
  test.use({ heloEnabled: true, mailgunEnabled: true });

  test('publish and send delivers a personal email to each member, unsubscribes in one click and counts the opens', async ({
    helo: heloFixture,
    mailgun,
    page,
  }) => {
    const helo = enabled(heloFixture);
    // Email analytics runs on a five-minute cron with a random offset, so the
    // counts can take that long to reach Admin
    test.setTimeout(9 * 60_000);
    // Every recipient opens, at once, so the counts are known
    helo.configure({ openedRate: 1, minOpenDelaySeconds: 0, maxOpenDelaySeconds: 0 });

    // A second newsletter, so unsubscribing from the one sent can leave the member on another
    const otherNewsletterId = await createNewsletter(page.request, `Other ${Date.now()}`);
    const newsletters = (await getNewsletterIds(page.request)).map((id) => ({ id }));
    expect(newsletters).toContainEqual({ id: otherNewsletterId });

    const memberFactory = createMemberFactory(page.request);
    const plain = await memberFactory.create({
      email: 'helo-grace@example.com',
      name: 'Grace Hopper',
      newsletters,
    });
    const hostile = await memberFactory.create({
      email: 'helo-mallory@example.com',
      name: '<script>alert(1)</script>Mallory Evil',
      newsletters,
    });
    const members = [plain, hostile];

    const title = `helo-publish-send-${Date.now()}`;
    const post = await createPostFactory(page.request).createWithCards('email', {
      title,
      status: 'draft',
    });

    const editor = new PostEditorPage(page);
    await editor.gotoPost(post.id);
    await expect(editor.lexicalEditor).toBeVisible();
    await editor.publishFlow.open();
    await expect(editor.publishFlow.optionsStep).toBeVisible();
    await editor.publishFlow.selectPublishType('publish+send');
    await editor.publishFlow.confirm();
    await expect(page).toHaveURL(`/ghost/#/posts/analytics/${post.id}`);

    const sent = await readEmail(page, post.id);
    expect(sent.email).not.toBeNull();
    const sentNewsletterId: string = sent.newsletter.id;
    expect(sentNewsletterId).not.toBe(otherNewsletterId);

    const messages = await helo.waitForMessages(2);
    expect(messages).toHaveLength(2);
    expect(mailgun?.getMessageCount()).toBe(0);
    expect(messages.map((message) => message.to).sort()).toEqual(
      members.map((member) => member.email).sort(),
    );

    // Helo gives each message its own id, the one its Message-Id header carries; Ghost sets none
    expect(new Set(messages.map((message) => message.id)).size).toBe(2);
    for (const message of messages) {
      expect(Object.keys(message.headers).map((name) => name.toLowerCase())).not.toContain(
        'message-id',
      );
      expect(message.mailType).toBe('broadcast');
      expect(message.subject).toBe(title);
    }

    // Tags are written into headers in plain text, so they carry nothing about a member
    for (const message of messages) {
      const tags = message.tags.join(' ');
      for (const member of members) {
        expect(tags).not.toContain(member.id);
        expect(tags).not.toContain(member.uuid);
        expect(tags).not.toContain(member.email);
      }
    }

    // Personalised once per member, and escaped exactly once
    const toGrace = messages.find((message) => message.to === plain.email)!;
    const toMallory = messages.find((message) => message.to === hostile.email)!;
    expect(toGrace.text).toContain('Hey Grace,');
    expect(toGrace.html).toContain('<span>Grace</span>');
    expect(toMallory.html).toContain('<span>&lt;script&gt;alert(1)&lt;/script&gt;Mallory</span>');
    expect(toMallory.html).not.toContain('<script>alert(1)');
    expect(toMallory.html).not.toContain('&amp;lt;script');
    for (const message of messages) {
      expect(message.html).not.toMatch(/\{\{|%%\{/);
    }

    // One unsubscribe link in the body and one List-Unsubscribe header, both for this member
    // and this newsletter
    for (const message of messages) {
      const member = members.find((candidate) => candidate.email === message.to)!;
      expect(message.unsubscribeUrl).toContain(`uuid=${member.uuid}`);

      const links = [...message.html.matchAll(/href="([^"]*\/unsubscribe\/[^"]*)"/g)];
      expect(links).toHaveLength(1);
      expect(links[0][1].replaceAll('&amp;', '&')).toBe(message.unsubscribeUrl);

      const unsubscribeHeaders = Object.keys(message.headers).filter(
        (name) => name.toLowerCase() === 'list-unsubscribe',
      );
      expect(unsubscribeHeaders).toHaveLength(1);
    }

    // A one-click unsubscribe reaches Helo's proxy, which forwards it to Ghost
    const proxyUrl = headerUrl(toGrace.headers['List-Unsubscribe']);
    expect(proxyUrl).not.toBe(toGrace.unsubscribeUrl);
    const unsubscribe = await page.request.post(proxyUrl, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      data: 'List-Unsubscribe=One-Click',
    });
    expect(unsubscribe.status()).toBe(200);
    const forwarded = helo.getUnsubscribes();
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].url).toBe(toGrace.unsubscribeUrl);
    // Ghost answers a one-click unsubscribe with 201
    expect(forwarded[0].status).toBe(201);

    // Off the newsletter that was sent, still on the other one
    const graceAfter = await readMember(page.request, plain.id);
    const graceNewsletters = graceAfter.newsletters.map((newsletter) => newsletter.id);
    expect(graceNewsletters).not.toContain(sentNewsletterId);
    expect(graceNewsletters).toContain(otherNewsletterId);
    const malloryAfter = await readMember(page.request, hostile.id);
    expect(malloryAfter.newsletters.map((newsletter) => newsletter.id)).toContain(sentNewsletterId);

    // The analytics job reads Helo's events into the email's counts
    await expect
      .poll(
        async () => {
          const { email } = await readEmail(page, post.id);
          return {
            delivered: email.delivered_count,
            opened: email.opened_count,
          };
        },
        { timeout: 7 * 60_000, intervals: [10_000] },
      )
      .toEqual({ delivered: 2, opened: 2 });

    const analytics = new PostAnalyticsNewsletterPage(page);
    await analytics.gotoForPost(post.id);
    await expect(analytics.sentKpi).toContainText('2');
    await expect(analytics.openedKpi).toContainText('2');
  });
});
