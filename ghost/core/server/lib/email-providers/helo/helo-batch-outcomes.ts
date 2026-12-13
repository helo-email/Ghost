import type { BatchOutcome, BatchOutcomeSource, BatchRecipientFailure } from '../batch-outcomes';
import { EmailProviderError } from '../errors';
import { RECIPIENTS_SUPPRESSED } from '../errors';
import type { HeloApi } from './helo-api';

/** Helo's failure and suppression lists take any page size; this matches its event pages */
const PAGE_LIMIT = 500;
/** Ghost's error column needs an SMTP code, which Helo's failures don't carry */
const FAILURE_CODE = 550;
const MAXIMUM_MESSAGE_LENGTH = 2000;
const SUPPRESSED_MESSAGE =
  "Helo didn't send to this address because it is on the channel's suppression list";

export type HeloBatchOutcomesOptions = {
  api: HeloApi;
};

/**
 * Reads a finished broadcast's failures and suppressed recipients, which Helo reports only on the
 * broadcast. Helo lists each suppressed recipient twice, in `/failures` as
 * `recipients_suppressed` and in `/suppressions`, so only `/suppressions` is read for them.
 */
export function createHeloBatchOutcomes({ api }: HeloBatchOutcomesOptions): BatchOutcomeSource {
  return {
    async readOutcome(broadcastId) {
      let broadcast;
      try {
        // A broadcast Helo stored to process later, after accepting it as `delayed`, isn't
        // found until then, so a 404 is expected for a while and isn't logged
        broadcast = await api.request(null, (helo) => helo.broadcasts.retrieve(broadcastId), {
          logged: (error) => error.statusCode !== 404,
        });
      } catch (err) {
        if (err instanceof EmailProviderError && err.statusCode === 404) {
          return { status: 'not-found' };
        }
        throw err;
      }
      if (broadcast.status !== 'completed' && broadcast.status !== 'canceled') {
        return { status: 'unfinished' };
      }

      const failures: BatchRecipientFailure[] = [];
      let unattributedFailureCount = 0;
      for await (const failure of pages((offset) =>
        api.request(null, (helo) =>
          helo.broadcasts.listFailures(broadcastId, { limit: PAGE_LIMIT, offset }),
        ),
      )) {
        if (failure.errorCode === RECIPIENTS_SUPPRESSED) {
          continue;
        }
        // Helo leaves out the recipients once it no longer holds the broadcast's content
        const recipients = failure.recipients?.to ?? [];
        if (recipients.length === 0) {
          unattributedFailureCount += 1;
          continue;
        }
        for (const { email } of recipients) {
          failures.push({
            id: `${broadcastId}:failure:${failure.messageIndex}:${email}`,
            recipientEmail: email,
            suppressed: false,
            error: {
              code: FAILURE_CODE,
              message: `${failure.errorCode}: ${failure.errorMessage}`.slice(
                0,
                MAXIMUM_MESSAGE_LENGTH,
              ),
              enhancedCode: null,
            },
          });
        }
      }

      for await (const email of pages((offset) =>
        api.request(null, (helo) =>
          helo.broadcasts.listSuppressions(broadcastId, { limit: PAGE_LIMIT, offset }),
        ),
      )) {
        failures.push({
          id: `${broadcastId}:suppressed:${email}`,
          recipientEmail: email,
          suppressed: true,
          error: { code: FAILURE_CODE, message: SUPPRESSED_MESSAGE, enhancedCode: null },
        });
      }

      return {
        status: 'finished',
        acceptedAt: new Date(broadcast.createdAt),
        failures,
        unattributedFailureCount,
      } satisfies BatchOutcome;
    },
  };
}

/** Reads every page of an offset-paged list */
async function* pages<T>(
  readPage: (offset: number) => Promise<{ totalCount: number; results: T[] }>,
): AsyncGenerator<T> {
  let offset = 0;
  for (;;) {
    const page = await readPage(offset);
    yield* page.results;
    offset += page.results.length;
    if (page.results.length === 0 || offset >= page.totalCount) {
      return;
    }
  }
}
