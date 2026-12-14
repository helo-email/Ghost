import { describe, expect, it } from 'vitest';
import { isBulkEmailConfigured } from './bulk-email-configured';

describe('isBulkEmailConfigured', () => {
  it("follows a newer Core's answer for its provider", () => {
    expect(
      isBulkEmailConfigured(
        { bulkEmailProvider: 'helo', bulkEmailIsConfigured: true, mailgunIsConfigured: false },
        { mailgunInSettings: false },
      ),
    ).toBe(true);
    expect(
      isBulkEmailConfigured(
        { bulkEmailProvider: 'helo', bulkEmailIsConfigured: false, mailgunIsConfigured: true },
        { mailgunInSettings: true },
      ),
    ).toBe(false);
  });

  it('counts Mailgun settings saved since config loaded while Mailgun is the provider', () => {
    expect(
      isBulkEmailConfigured(
        { bulkEmailProvider: 'mailgun', bulkEmailIsConfigured: false },
        { mailgunInSettings: true },
      ),
    ).toBe(true);
  });

  it('falls back to Mailgun from config or settings on an older Core', () => {
    expect(isBulkEmailConfigured({ mailgunIsConfigured: true }, { mailgunInSettings: false })).toBe(
      true,
    );
    expect(isBulkEmailConfigured({ mailgunIsConfigured: false }, { mailgunInSettings: true })).toBe(
      true,
    );
    expect(
      isBulkEmailConfigured({ mailgunIsConfigured: false }, { mailgunInSettings: false }),
    ).toBe(false);
  });
});
