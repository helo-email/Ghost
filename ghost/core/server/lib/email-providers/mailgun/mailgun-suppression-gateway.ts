import type { SuppressionGateway, SuppressionReason } from '../suppressions';
import type { MailgunProviderOptions, MailgunSuppressionType } from './mailgun-api';

/** Mailgun keeps a list per reason, and lets Ghost remove an address from any of them */
const SUPPRESSION_TYPES: Readonly<Record<SuppressionReason, MailgunSuppressionType>> = {
  bounce: 'bounces',
  complaint: 'complaints',
  unsubscribe: 'unsubscribes',
};

export const MAILGUN_REMOVABLE_SUPPRESSIONS: ReadonlySet<SuppressionReason> = new Set(
  Object.keys(SUPPRESSION_TYPES) as SuppressionReason[],
);

export function createMailgunSuppressionGateway(
  options: Pick<MailgunProviderOptions, 'mailgunClient'>,
): SuppressionGateway {
  return {
    async remove(email, reason) {
      const removed = await options.mailgunClient.removeSuppression(
        SUPPRESSION_TYPES[reason],
        email,
      );
      return removed ? 'removed' : 'failed';
    },
  };
}
