/** One recipient a finished batch didn't reach */
export type BatchRecipientFailure = {
  /** Stable across reads of the same batch, so it can be stored as the failure's event id */
  readonly id: string;
  readonly recipientEmail: string;
  /**
   * The provider dropped the message because the address is on its suppression list. Ghost then
   * suppresses the address itself, as for a suppressed bounce event
   */
  readonly suppressed: boolean;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly enhancedCode: string | null;
  };
};

export type BatchOutcome =
  /** The provider doesn't know the batch, which may not have been created yet */
  | { readonly status: 'not-found' }
  /** The provider is still sending the batch */
  | { readonly status: 'unfinished' }
  | {
      readonly status: 'finished';
      /** When the provider accepted the batch, which the failures are dated */
      readonly acceptedAt: Date;
      readonly failures: ReadonlyArray<BatchRecipientFailure>;
      /** Failures the provider reported without the recipient, so Ghost can't record them */
      readonly unattributedFailureCount: number;
    };

/**
 * For a provider that reports some failures only on the batch, never as delivery events, such as
 * recipients it dropped as suppressed or messages it couldn't build. Ghost reads a batch's outcome
 * once the provider has finished sending it.
 */
export type BatchOutcomeSource = {
  /** Reads the outcome of a batch by the id its send returned as `providerBatchId` */
  readOutcome(providerBatchId: string): Promise<BatchOutcome>;
};
