import type { EmailProvider, EmailProviderName } from './provider';

/** The provider Ghost sends with now, and every provider it can read events from */
export type SelectedEmailProvider = EmailProvider & {
  /** The provider `choose` names now */
  current(): EmailProvider;
  /** Every provider, the current one included */
  readonly all: ReadonlyArray<EmailProvider>;
};

/**
 * One provider that passes each call to whichever provider `choose` names at that moment, so a
 * change of provider applies to the next call without a restart. A caller that records which
 * provider sent something reads `name` in the same tick as it starts the send.
 */
export function selectEmailProvider(
  providers: Readonly<Record<EmailProviderName, EmailProvider>>,
  choose: () => EmailProviderName,
): SelectedEmailProvider {
  const current = () => providers[choose()];
  return {
    current,
    all: Object.values(providers),
    get name() {
      return current().name;
    },
    get capabilities() {
      return current().capabilities;
    },
    get events() {
      return current().events;
    },
    get suppressions() {
      return current().suppressions;
    },
    get batchOutcomes() {
      return current().batchOutcomes;
    },
    isConfigured: () => current().isConfigured(),
    getMaximumRecipients: () => current().getMaximumRecipients(),
    getMaximumMessages: () => current().getMaximumMessages(),
    getTargetDeliveryWindow: () => current().getTargetDeliveryWindow(),
    sendBatch: (email, options) => current().sendBatch(email, options),
    sendMessages: (batch) => current().sendMessages(batch),
    sendSingle: (email) => current().sendSingle(email),
  };
}
