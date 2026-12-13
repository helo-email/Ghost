import errors from '@tryghost/errors';

/** Refuses to let Ghost email an address its email provider still drops mail to */
export function suppressionKeptError(): Error {
  return new errors.ValidationError({
    message: "The email provider won't remove this address from its suppression list",
    context: "Ghost can't email this address until the provider's support removes it",
    code: 'SUPPRESSION_KEPT_BY_PROVIDER',
  });
}

/** Throws unless `removeEmail` removed the address */
export function assertSuppressionRemoved(removal: 'removed' | 'not-permitted' | 'failed'): void {
  if (removal === 'not-permitted') {
    throw suppressionKeptError();
  }
  if (removal !== 'removed') {
    throw new errors.InternalServerError({
      message: 'Failed to remove email suppression.',
    });
  }
}
