const models = require('../../models');
const StoredEmailSuppressionList = require('./stored-email-suppression-list');

/**
 * @param {() => import('../../lib/email-providers/suppressions').SuppressionGateway} getSuppressionGateway
 */
module.exports = function createEmailSuppressionList(getSuppressionGateway) {
  return new StoredEmailSuppressionList({
    Suppression: models.Suppression,
    getSuppressionGateway,
  });
};
