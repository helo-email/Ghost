import assert from 'node:assert/strict';
import { MAILGUN_STREAM_TAGS } from '../../../../../../core/server/lib/email-providers/mailgun/mailgun-api';
import {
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
});
