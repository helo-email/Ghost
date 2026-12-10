import assert from 'node:assert/strict';

import { normalizeMailgunMessageId } from '../../../../../core/server/lib/mailgun/mailgun-message-id';

describe('Mailgun message ID handling', function () {
  describe('normalizeMailgunMessageId', function () {
    it('normalizes Mailgun message IDs', function () {
      assert.equal(normalizeMailgunMessageId('<mailgun-message-id>'), 'mailgun-message-id');
      assert.equal(normalizeMailgunMessageId(' mailgun-message-id '), 'mailgun-message-id');
      assert.equal(normalizeMailgunMessageId(''), '');
    });
  });
});
