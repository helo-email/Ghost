import { defineService } from '#support/service';
import { createMailgunEmailProvider } from '../../lib/email-providers/mailgun/mailgun-email-provider';
import type { EmailProvider } from '../../lib/email-providers/provider';
import type { SiteDependencies } from '../../../site-dependencies';

/**
 * Builds Ghost's one email provider, which is Mailgun for now. It needs nothing else ready first:
 * the Mailgun client reads config and settings on every request, so settings edits apply to the
 * next one. Services that remove suppressions read `.service` once boot has initialized this root.
 */
export default defineService(
  'Email provider',
  ({ config }: Pick<SiteDependencies, 'config'>): EmailProvider => {
    const settingsCache = require('../../../shared/settings-cache');
    const MailgunClient = require('../../lib/mailgun/mailgun-client');
    const { recipientVerificationError } = require('../email-service/recipient-accounting');

    return createMailgunEmailProvider({
      mailgunClient: new MailgunClient({
        config,
        settings: settingsCache,
      }),
      config,
      recipientVerificationError,
    });
  },
);
