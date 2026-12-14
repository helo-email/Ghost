import nock from 'nock';
// @ts-expect-error This module lacks type definitions.
import MailgunClient from '../../../../../../core/server/lib/mailgun/mailgun-client';
import { createMailgunEmailProvider } from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-email-provider';
import { recipientVerificationError } from '../../../../../../core/server/services/email-service/recipient-accounting';
import type { ProviderHarness } from '../../../../../utils/email-provider-contract';
import {
  FAKE_MAILGUN_CONFIG,
  fakeMailgunApi,
} from '../../../../../utils/email-provider-contract/fake-mailgun-api';

export { MAILGUN_DOMAIN } from '../../../../../utils/email-provider-contract/fake-mailgun-api';

/** The real `MailgunClient` and Mailgun provider, sending to the fake Mailgun API */
export function createMailgunHarness({ configured }: { configured: boolean }): ProviderHarness {
  const bulkEmail = {
    batchSize: 10,
    ...(configured ? { mailgun: FAKE_MAILGUN_CONFIG } : {}),
  };
  const config = {
    get: (key: string) => (key === 'bulkEmail' ? bulkEmail : undefined),
  };
  const mailgunClient = new MailgunClient({ config, settings: { get: () => null } });
  const provider = createMailgunEmailProvider({
    mailgunClient,
    config,
    recipientVerificationError,
  });

  // A request the fake doesn't match fails instead of reaching Mailgun
  nock.disableNetConnect();
  const fake = fakeMailgunApi();

  return {
    ...fake,
    provider,
    errorDetailsHoldRequest: true,
    close: async () => {
      await fake.close();
      nock.enableNetConnect();
    },
  };
}
