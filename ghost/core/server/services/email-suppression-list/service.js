const models = require('../../models');
const MailgunEmailSuppressionList = require('./mailgun-email-suppression-list');

/**
 * @param {() => import('../../lib/email-providers/suppressions').SuppressionGateway} getSuppressionGateway
 */
module.exports = function createEmailSuppressionList(getSuppressionGateway) {
  return new MailgunEmailSuppressionList({
    Suppression: models.Suppression,
    getSuppressionGateway,
  });
};
