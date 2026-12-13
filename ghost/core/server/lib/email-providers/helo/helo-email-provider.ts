import type { EmailProvider } from '../provider';
import type { HeloApi } from './helo-api';
import { createHeloBatchOutcomes } from './helo-batch-outcomes';
import { createHeloEventSource } from './helo-event-source';
import { createHeloSender, type HeloSenderOptions } from './helo-sender';
import { createHeloSuppressionGateway } from './helo-suppression-gateway';

/**
 * Helo as one email provider: its sender, event source, suppression gateway and the outcomes of
 * finished broadcasts, over one API client
 */
export function createHeloEmailProvider(
  options: HeloSenderOptions & { api: HeloApi },
): EmailProvider {
  const { api } = options;
  return {
    ...createHeloSender(options),
    events: createHeloEventSource({ api }),
    suppressions: createHeloSuppressionGateway({ api }),
    batchOutcomes: createHeloBatchOutcomes({ api }),
  };
}
