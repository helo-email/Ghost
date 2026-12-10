import assert from 'node:assert/strict';
import {
  MAILGUN_STREAM_TAGS,
  type MailgunApiClient,
} from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-api';
import {
  createMailgunSender,
  failureForStatus,
  responseStatus,
} from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-sender';
import { runEmailProviderContractTests } from '../../../../../utils/email-provider-contract';
import { createMailgunHarness } from './mailgun-harness';

describe('Mailgun email provider', function () {
  runEmailProviderContractTests(createMailgunHarness, { describe, it });

  describe('failureForStatus', function () {
    it.each([
      [null, 'outcome-unknown'],
      [408, 'outcome-unknown'],
      [504, 'outcome-unknown'],
      [429, 'transient'],
      [500, 'transient'],
      [503, 'transient'],
      [400, 'permanent'],
      [401, 'permanent'],
      [404, 'permanent'],
    ] as const)('treats status %s as %s', function (status, failure) {
      assert.equal(failureForStatus(status), failure);
    });
  });

  describe('responseStatus', function () {
    it.each([
      [{ status: 400, message: 'ECONNRESET', details: 'socket hang up' }, null],
      [{ status: 400, message: 'ETIMEDOUT', details: 'timeout of 60000ms exceeded' }, null],
      [{ status: 400, message: 'ECONNABORTED', details: 'timeout of 60000ms exceeded' }, null],
      [{ status: 400, message: 'ERR_NETWORK', details: 'Network Error' }, null],
      [{ status: 400, message: 'Bad Request', details: "'to' parameter is missing" }, 400],
      [{ status: 400, message: 'ERR_BAD_REQUEST', details: 'Forbidden' }, 400],
      [{ status: 502, message: 'ERR_BAD_RESPONSE', details: '' }, 502],
      [{ status: 503, message: 'Service Unavailable', details: '' }, 503],
      [{ status: '502', message: 'Bad Gateway', details: '' }, null],
    ])('reads %o as status %s', function (error, status) {
      assert.equal(responseStatus(error), status);
    });
  });

  it('tags each stream the way email analytics filters it', function () {
    assert.deepEqual(MAILGUN_STREAM_TAGS, {
      newsletters: 'bulk-email',
      automations: 'automation-email',
      gifts: 'gift-delivery',
    });
  });

  describe('a newsletter batch the client fails', function () {
    /** Sends a one-recipient batch through a client whose send throws `thrown` */
    async function failedBatch(thrown: unknown) {
      return failedBatchWith(async () => {
        throw thrown;
      });
    }

    /** Sends a one-recipient batch through a client whose send is `send` */
    async function failedBatchWith(send: () => Promise<unknown>) {
      const mailgunClient = {
        isConfigured: () => true,
        getBatchSize: () => 1000,
        send,
      } as unknown as MailgunApiClient;
      const sender = createMailgunSender({
        mailgunClient,
        config: { get: () => undefined },
        recipientVerificationError: () => new Error('unexpected'),
      });
      return sender
        .sendBatch(
          {
            emailId: 'email-id',
            from: 'site@example.com',
            replyTo: null,
            subject: 'Hello',
            html: '<p>Hello</p>',
            plaintext: 'Hello',
            replacementDefinitions: [],
            recipients: [
              {
                email: 'member@example.com',
                replacements: [],
              },
            ],
          },
          {
            openTrackingEnabled: false,
            clickTrackingEnabled: false,
          },
        )
        .then(
          () => assert.fail('the batch should fail'),
          (err: unknown) => err as Record<string, unknown>,
        );
    }

    it('calls a refusal without a message "Mailgun Error"', async function () {
      const err = await failedBatch({
        error: {
          status: 400,
          message: '',
          details: 'from parameter is missing',
        },
        messageData: { to: ['member@example.com'] },
      });

      assert.equal(err.message, 'Mailgun Error: from parameter is missing');
    });

    it('wraps an error that is not a Mailgun refusal as Ghost always has', async function () {
      const err = await failedBatch(new Error('Unknown Error'));

      assert.equal(err.code, 'BULK_EMAIL_SEND_FAILED');
      assert.equal(err.message, 'Unknown Error');
      // EmailError's default for an error that names no status, as Ghost saved before
      assert.equal(err.statusCode, 500);
      assert.equal(err.context, 'Mailgun Error');
      assert.equal(err.errorDetails, undefined);
      assert.equal(err.failure, 'outcome-unknown');
    });

    it('fails a batch Mailgun accepts without an id as Ghost always has', async function () {
      const err = await failedBatchWith(async () => ({ message: 'Queued' }));

      assert.equal(err.code, 'BULK_EMAIL_SEND_FAILED');
      assert.equal(err.message, 'Mailgun accepted the batch without returning a message id');
      assert.equal(err.statusCode, 500);
      assert.equal(err.context, 'Mailgun Error');
      assert.equal(err.failure, 'outcome-unknown');
    });

    it('calls an error without a message "Mailgun Error"', async function () {
      const err = await failedBatch(new Error(''));

      assert.equal(err.message, 'Mailgun Error');
    });

    it('keeps the context of an error that is not a Mailgun refusal', async function () {
      const err = await failedBatch(Object.assign(new Error('Unknown Error'), { context: 'Lost' }));

      assert.equal(err.context, 'Lost');
    });
  });
});
