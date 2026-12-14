/** The public config properties that say whether Ghost can send newsletters */
export interface BulkEmailConfig {
  /** Whether config, not settings, configures Mailgun. Every Core has it */
  mailgunIsConfigured?: unknown;
  /** The provider Core sends newsletters with. Missing on a Core older than provider choice */
  bulkEmailProvider?: unknown;
  /** Whether that provider can send. Missing on a Core older than provider choice */
  bulkEmailIsConfigured?: unknown;
}

/**
 * Whether Ghost can send newsletters. A newer Core says whether its provider can send. Mailgun
 * credentials in settings still count while Mailgun is that provider, as saving them doesn't
 * reload config. An older Core sends only with Mailgun, from config or settings.
 */
export function isBulkEmailConfigured(
  config: BulkEmailConfig,
  { mailgunInSettings }: { mailgunInSettings: boolean },
): boolean {
  if (typeof config.bulkEmailIsConfigured !== 'boolean') {
    return mailgunInSettings || config.mailgunIsConfigured === true;
  }
  return (
    config.bulkEmailIsConfigured || (config.bulkEmailProvider === 'mailgun' && mailgunInSettings)
  );
}
