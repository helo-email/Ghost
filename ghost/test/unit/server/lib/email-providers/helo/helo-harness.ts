import nock from 'nock';
import {
  createHeloApi,
  type HeloConfig,
} from '../../../../../../core/server/lib/email-providers/helo/helo-api';
import { createHeloEmailProvider } from '../../../../../../core/server/lib/email-providers/helo/helo-email-provider';
import { recipientVerificationError } from '../../../../../../core/server/services/email-service/recipient-accounting';
import type { ProviderHarness } from '../../../../../utils/email-provider-contract';
import {
  FAKE_HELO_CONFIG,
  fakeHeloApi,
  type FakeHeloApi,
} from '../../../../../utils/email-provider-contract/fake-helo-api';

export {
  HELO_API,
  HELO_CHANNEL_ID,
  type HeloActivityEvent,
  type HeloSuppressionReason,
  type SendRequest,
  type SuppressionRequest,
} from '../../../../../utils/email-provider-contract/fake-helo-api';

export type HeloHarnessOptions = {
  configured: boolean;
  /** Whether Ghost's config names the channel. True unless set */
  channelInConfig?: boolean;
  /** An API key for the whole account, which lists every channel. Scoped to one unless set */
  accountKey?: boolean;
  /** `bulkEmail.batchSize`, unset by default */
  batchSize?: number;
  /** `bulkEmail.helo.tag`, unset by default */
  tag?: string;
};

export type HeloHarness = ProviderHarness &
  FakeHeloApi & {
    /** Every error the Helo API client logged */
    loggedErrors(): ReadonlyArray<unknown>;
  };

/** The Helo provider, built as Ghost builds it, sending to the fake Helo API */
export function createHeloHarness({
  configured,
  channelInConfig = true,
  accountKey = false,
  batchSize,
  tag,
}: HeloHarnessOptions): HeloHarness {
  const heloConfig: HeloConfig = {
    ...FAKE_HELO_CONFIG,
    channelId: channelInConfig ? FAKE_HELO_CONFIG.channelId : null,
    tag: tag ?? null,
  };
  const loggedErrors: unknown[] = [];
  const api = createHeloApi({
    getConfig: () => (configured ? heloConfig : null),
    userAgent: 'Ghost/test',
    logging: { error: (err: unknown) => loggedErrors.push(err) },
    metrics: { metric: async () => null },
  });
  const provider = createHeloEmailProvider({
    api,
    config: { get: (key) => (key === 'bulkEmail:batchSize' ? batchSize : undefined) },
    recipientVerificationError,
  });

  // A request the fake doesn't match fails instead of reaching Helo
  nock.disableNetConnect();
  const fake = fakeHeloApi({ accountKey });

  return {
    ...fake,
    provider,
    loggedErrors: () => loggedErrors,
    close: async () => {
      await fake.close();
      nock.enableNetConnect();
    },
  };
}
