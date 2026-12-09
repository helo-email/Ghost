import type { EmailProvider } from '../provider';
import type { MailgunProviderOptions } from './mailgun-api';
import { createMailgunEventSource } from './mailgun-event-source';
import { createMailgunSender } from './mailgun-sender';
import { createMailgunSuppressionGateway } from './mailgun-suppression-gateway';

/** Mailgun as one email provider: its sender, event source and suppression gateway over one client */
export function createMailgunEmailProvider(options: MailgunProviderOptions): EmailProvider {
  return {
    ...createMailgunSender(options),
    events: createMailgunEventSource(options),
    suppressions: createMailgunSuppressionGateway(options),
  };
}
