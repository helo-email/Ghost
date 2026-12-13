import ghostVersion from '@tryghost/version';
import { defineService } from '#support/service';
import { createHeloApi, readHeloConfig } from '../../lib/email-providers/helo/helo-api';
import { createHeloEmailProvider } from '../../lib/email-providers/helo/helo-email-provider';
import { createMailgunEmailProvider } from '../../lib/email-providers/mailgun/mailgun-email-provider';
import {
  selectEmailProvider,
  type SelectedEmailProvider,
} from '../../lib/email-providers/provider-selection';
import type { EmailProviderName } from '../../lib/email-providers/provider';
import type { SiteDependencies } from '../../../site-dependencies';

/**
 * Builds Ghost's email providers, and the one it sends with. Helo sends only while
 * `bulkEmail.provider` is `helo` and the `heloEmailProvider` labs flag is on, and Mailgun
 * otherwise; both are read on every call, so turning the flag off moves the next send back to
 * Mailgun. Each provider reads its credentials on every request, so config and settings edits
 * apply to the next one. It needs nothing else ready first. Services that send or remove
 * suppressions read `.service` once boot has initialized this root.
 */
export default defineService(
  'Email provider',
  ({
    config,
    logging,
    metrics,
  }: Pick<SiteDependencies, 'config' | 'logging' | 'metrics'>): SelectedEmailProvider => {
    const settingsCache = require('../../../shared/settings-cache');
    const labs = require('../../../shared/labs');
    const MailgunClient = require('../../lib/mailgun/mailgun-client');
    const { recipientVerificationError } = require('../email-service/recipient-accounting');

    const mailgun = createMailgunEmailProvider({
      mailgunClient: new MailgunClient({
        config,
        settings: settingsCache,
      }),
      config,
      recipientVerificationError,
    });
    const helo = createHeloEmailProvider({
      api: createHeloApi({
        getConfig: () => readHeloConfig(config),
        userAgent: `Ghost/${ghostVersion.original}`,
        logging,
        metrics,
      }),
      config,
      recipientVerificationError,
    });

    const choose = (): EmailProviderName =>
      config.get('bulkEmail:provider') === 'helo' && labs.isSet('heloEmailProvider')
        ? 'helo'
        : 'mailgun';
    return selectEmailProvider({ mailgun, helo }, choose);
  },
);
