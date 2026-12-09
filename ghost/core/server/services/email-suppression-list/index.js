const emailProvider = require('../email-provider').default;
const createEmailSuppressionList = require('./service');

// Members and email analytics require this list before boot initializes the email provider, so
// the list reads the provider's suppression gateway each time it removes a suppression.
module.exports = createEmailSuppressionList(() => emailProvider.service.suppressions);
