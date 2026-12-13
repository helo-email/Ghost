import type { SuppressionGateway, SuppressionReason, SuppressionRemoval } from '../suppressions';
import { heloChannelId, type HeloApi } from './helo-api';

type HeloMailType = 'broadcast' | 'transactional';

/**
 * The mail types each removable reason is held under. Helo keeps a suppression per address and
 * mail type: a bounce blocks both, and an unsubscribe only broadcasts. Helo refuses to remove a
 * complaint, so it isn't here. Add it, with its mail types, if Helo comes to allow that.
 */
const MAIL_TYPES: Readonly<Partial<Record<SuppressionReason, readonly HeloMailType[]>>> = {
  bounce: ['broadcast', 'transactional'],
  unsubscribe: ['broadcast'],
};

export const HELO_REMOVABLE_SUPPRESSIONS: ReadonlySet<SuppressionReason> = new Set(
  Object.keys(MAIL_TYPES) as SuppressionReason[],
);

/**
 * Removes an address from Helo's suppression list, through `POST /suppressions/remove`.
 *
 * Helo holds one suppression per address and mail type, and removes it whatever its reason,
 * except a complaint or an unsubscribe. So a bounce removal is `not-permitted` when the address is
 * held for one of those instead, as it stays blocked. An unsubscribe removal finds nothing to
 * remove in `delegated` mode, except a suppression Helo wrote itself when it couldn't reach Ghost,
 * which it refuses to remove.
 */
export function createHeloSuppressionGateway({ api }: { api: HeloApi }): SuppressionGateway {
  return {
    async remove(email, reason) {
      const mailTypes = MAIL_TYPES[reason];
      if (!mailTypes) {
        return 'not-permitted';
      }
      if (!api.isConfigured()) {
        return 'failed';
      }
      try {
        return await api.request(null, async (helo, config) => {
          const channelId = await heloChannelId(helo, config);
          let removal: SuppressionRemoval = 'removed';
          for (const mailType of mailTypes) {
            const { results } = await helo.suppressions.remove({
              channelId,
              mailType,
              emails: [email],
            });
            if (results.some((result) => result.success)) {
              continue;
            }
            // Helo also answers `success: false` when there's nothing to remove, and only its
            // message, which may change, says which. So whether the address is still listed decides
            const held = await helo.suppressions.list({ channelId, mailType, email, limit: 1 });
            if (held.results.length > 0) {
              removal = 'not-permitted';
            }
          }
          return removal;
        });
      } catch {
        // The request logged it
        return 'failed';
      }
    },
  };
}
