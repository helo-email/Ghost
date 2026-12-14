import type { HeloTestService } from '@/helpers/services/helo';
import type { MailgunTestService } from '@/helpers/services/mailgun';

export type BulkEmailProvider = 'mailgun' | 'helo';

/**
 * The provider a test that sends bulk email runs against: Mailgun unless
 * `GHOST_E2E_EMAIL_PROVIDER` is `helo`. CI's Helo leg sets it, so the tests that
 * send through the provider run against both.
 */
export function bulkEmailProviderFromEnv(env: NodeJS.ProcessEnv = process.env): BulkEmailProvider {
  const value = env.GHOST_E2E_EMAIL_PROVIDER;
  if (value === undefined || value === '' || value === 'mailgun') {
    return 'mailgun';
  }
  if (value === 'helo') {
    return 'helo';
  }
  throw new Error(`GHOST_E2E_EMAIL_PROVIDER must be "mailgun" or "helo", not "${value}"`);
}

/** What a test reads from whichever fake provider Ghost sends bulk email through */
export interface BulkEmailTestService {
  readonly provider: BulkEmailProvider;
  /** Every address the provider was asked to send to, sorted */
  recipients(): string[];
  /** Waits until the provider has been asked to send to `count` addresses, then returns them sorted */
  waitForRecipients(count: number, timeoutMs?: number): Promise<string[]>;
}

async function waitFor(
  provider: BulkEmailProvider,
  recipients: () => string[],
  count: number,
  timeoutMs: number,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = recipients();
    if (found.length >= count) {
      return found;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 250);
    });
  }
  throw new Error(
    `Timeout after ${timeoutMs}ms waiting for ${count} ${provider} recipient(s), got ${recipients().length}`,
  );
}

/** Mailgun takes one request per batch, each with many recipients */
export function mailgunBulkEmail(mailgun: MailgunTestService): BulkEmailTestService {
  const recipients = () =>
    mailgun
      .getMessages()
      .flatMap(({ to }) => to)
      .sort();
  return {
    provider: 'mailgun',
    recipients,
    waitForRecipients: (count, timeoutMs = 30000) =>
      waitFor('mailgun', recipients, count, timeoutMs),
  };
}

/** The fake Helo keeps one message per recipient, as Helo sends them */
export function heloBulkEmail(helo: HeloTestService): BulkEmailTestService {
  const recipients = () =>
    helo
      .getMessages()
      .map(({ to }) => to)
      .sort();
  return {
    provider: 'helo',
    recipients,
    waitForRecipients: (count, timeoutMs = 30000) => waitFor('helo', recipients, count, timeoutMs),
  };
}
