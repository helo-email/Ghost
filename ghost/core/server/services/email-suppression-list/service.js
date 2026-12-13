const models = require('../../models');
const StoredEmailSuppressionList = require('./stored-email-suppression-list');

/**
 * @param {() => Pick<import('../../lib/email-providers/provider').EmailProvider, 'capabilities' | 'suppressions'>} getEmailProvider
 */
module.exports = function createEmailSuppressionList(getEmailProvider) {
  return new StoredEmailSuppressionList({
    Suppression: models.Suppression,
    getEmailProvider,
  });
};
