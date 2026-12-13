import assert from 'node:assert/strict';
import logging from '@tryghost/logging';
import type { Knex } from 'knex';
import type { PrometheusClient } from '@tryghost/prometheus-metrics';
import type { ConfigInstance } from '../../../shared/config/loader';
import type { GhostMetrics } from '@tryghost/metrics';
import { EmailAnalyticsServiceWrapper } from './email-analytics-service-wrapper';
import { EmailAnalyticsPipeline } from './email-analytics-pipeline';
import { HeloBroadcastReconciler } from './helo-broadcast-reconciler';
import type { BatchEventProcessor } from './batch-event-processor';
import type { CursorSeed, JobNames } from './email-analytics-service';
// @ts-expect-error This module lacks type definitions.
import { AGGREGATE_MEMBER_STATS_METRIC_NAME } from './newsletter-email-analytics-batch-processor';
// @ts-expect-error This module lacks type definitions.
import { NewsletterEmailAnalyticsBatchProcessor } from './newsletter-email-analytics-batch-processor';
// @ts-expect-error This module lacks type definitions.
import NewsletterEmailEventStorage from '../email-service/newsletter-email-event-storage';
// @ts-expect-error This module lacks type definitions.
import EmailEventProcessor from '../email-service/email-event-processor';
import type membersService from '../members';
// @ts-expect-error This module lacks type definitions.
import type EmailSuppressionList from '../email-suppression-list';
// @ts-expect-error This module lacks type definitions.
import type { EmailRecipientFailure, EmailSpamComplaintEvent, Email } from '../../models';
import type DomainEvents from '@tryghost/domain-events';
import { Queries, type ProviderScope, type ProviderSends } from './lib/queries';
import type {
  EmailProvider,
  EmailProviderName,
  EmailStream,
} from '../../lib/email-providers/provider';
import type * as AutomationsApi from '../automations/automations-api';
import { AutomationEmailAnalyticsBatchProcessor } from './automation-email-analytics-batch-processor';
import { GiftEmailAnalyticsBatchProcessor } from './gift-email-analytics-batch-processor';
import type { GiftDeliveryService } from '../gifts/gift-delivery-service';
import EmailAnalyticsFetchLatestJob from './jobs/email-analytics-fetch-latest-job';
import EmailAnalyticsAutomationFetchLatestJob from './jobs/email-analytics-automation-fetch-latest-job';
import EmailAnalyticsGiftFetchLatestJob from './jobs/email-analytics-gift-fetch-latest-job';

/**
 * How long after a provider's last send in a stream Ghost keeps reading its events, so opens and
 * bounces that arrive after a switch are still recorded
 */
const PROVIDER_DRAIN_MS = 30 * 24 * 60 * 60 * 1000;

/** The automation recipient column each provider's message id is stored in */
const AUTOMATION_MESSAGE_ID_COLUMNS: Readonly<Record<EmailProviderName, string>> = {
  mailgun: 'mailgun_message_id',
  helo: 'helo_message_id',
};

type AnalyticsProvider = Pick<EmailProvider, 'name' | 'events' | 'capabilities' | 'batchOutcomes'>;

let newsletters: EmailAnalyticsPipeline | undefined;
let automations: EmailAnalyticsPipeline | undefined;
let gifts: EmailAnalyticsPipeline | undefined;
let broadcastReconciler: HeloBroadcastReconciler | undefined;

export function getNewsletters(): EmailAnalyticsPipeline {
  assert(newsletters, 'Newsletter email analytics should be initialized');
  return newsletters;
}

export function getAutomations(): EmailAnalyticsPipeline {
  assert(automations, 'Automation email analytics should be initialized');
  return automations;
}

export function getGifts(): EmailAnalyticsPipeline {
  assert(gifts, 'Gift email analytics should be initialized');
  return gifts;
}

export function getBroadcastReconciler(): HeloBroadcastReconciler {
  assert(broadcastReconciler, 'Helo broadcast reconciliation should be initialized');
  return broadcastReconciler;
}

/**
 * Mailgun's jobs keep the names they had before there was a second provider, so existing sites
 * carry on from their stored cursors. Another provider's jobs name it, such as
 * `email-analytics-helo-latest-opened`
 */
export function jobNamesFor(provider: EmailProviderName, jobNames: JobNames): JobNames {
  if (provider === 'mailgun') {
    return jobNames;
  }
  const rename = (name: string) =>
    name.replace(/^email-analytics-/, `email-analytics-${provider}-`);
  return {
    latestNonOpened: rename(jobNames.latestNonOpened),
    missing: rename(jobNames.missing),
    latestOpened: rename(jobNames.latestOpened),
    scheduled: rename(jobNames.scheduled),
  };
}

/** One stream's analytics, and where it records which provider sent what */
type StreamAnalytics = {
  logName: string;
  jobType: string;
  stream: EmailStream;
  /** Mailgun's job names */
  jobNames: JobNames;
  cursorSeed: Omit<CursorSeed, 'providerScope'>;
  /** The stream's recipient rows that the provider sent, which seed its cursor */
  providerScope: (provider: EmailProviderName) => ProviderScope;
  /** Where the stream records its sends, to tell whether the provider sent any lately */
  providerSends: (provider: EmailProviderName) => ProviderSends;
  createEventProcessor: (provider: EmailProviderName) => BatchEventProcessor;
};

type ShutdownRegistry = {
  registerPreStopTask(task: () => void, label?: string): void;
};

function registerShutdownTasks(ghostServer: ShutdownRegistry | undefined) {
  if (!ghostServer) {
    return;
  }
  for (const [name, wrapper] of [
    ['newsletters', newsletters],
    ['automations', automations],
    ['gifts', gifts],
    ['Helo broadcasts', broadcastReconciler],
  ] as const) {
    ghostServer.registerPreStopTask(
      () => wrapper?.onPreStop(),
      `Email analytics: ${name} (stop fetching)`,
    );
  }
}

export const init = ({
  automationsApi,
  config,
  db,
  domainEvents,
  emailProviders,
  emailSuppressionList,
  ghostServer,
  giftDeliveryService,
  membersRepository,
  models: { Email, EmailRecipientFailure, EmailSpamComplaintEvent },
  metrics,
  prometheusClient,
}: {
  automationsApi: Pick<
    typeof AutomationsApi,
    'getAutomatedEmailRecipientsByMessageIds' | 'trackEmailDeliveredAndOpened'
  >;
  config: Pick<ConfigInstance, 'get'>;
  db: { knex: Knex };
  domainEvents: Pick<typeof DomainEvents, 'dispatch'>;
  /**
   * The provider Ghost sends with, and every other provider Ghost can read events from, whose
   * events are read while they have sent anything in the last 30 days
   */
  emailProviders: {
    active: AnalyticsProvider;
    others: ReadonlyArray<AnalyticsProvider>;
  };
  emailSuppressionList: Pick<typeof EmailSuppressionList, 'removeComplaint' | 'removeUnsubscribe'>;
  ghostServer?: ShutdownRegistry;
  giftDeliveryService: Pick<GiftDeliveryService, 'recordOutcome'>;
  membersRepository: Pick<typeof membersService.api.members, 'get' | 'update'>;
  models: {
    Email: Email;
    EmailRecipientFailure: EmailRecipientFailure;
    EmailSpamComplaintEvent: EmailSpamComplaintEvent;
  };
  metrics: Pick<GhostMetrics, 'metric'>;
  prometheusClient: Pick<PrometheusClient, 'registerCounter' | 'getMetric'> | null;
}) => {
  if (newsletters) {
    // An in-process restart (test harness) keeps these instances but boots a
    // new server, whose stop must signal them and whose start re-arms them.
    for (const wrapper of [newsletters, automations, gifts, broadcastReconciler]) {
      wrapper?.onStart();
    }
    registerShutdownTasks(ghostServer);
    return;
  }

  const queries = new Queries(db.knex);

  const newsletterEmailEventProcessor = new EmailEventProcessor({
    domainEvents,
    db,
    eventStorage: new NewsletterEmailEventStorage({
      config,
      db,
      membersRepository,
      models: {
        Email,
        EmailRecipientFailure,
        EmailSpamComplaintEvent,
      },
      emailSuppressionList,
      prometheusClient,
    }),
    prometheusClient,
  });

  prometheusClient?.registerCounter({
    name: AGGREGATE_MEMBER_STATS_METRIC_NAME,
    help: 'Count of member stats aggregations',
  });

  const createPipeline = (analytics: StreamAnalytics): EmailAnalyticsPipeline => {
    const forProvider = (provider: AnalyticsProvider) => {
      const providerSends = analytics.providerSends(provider.name);
      return {
        provider: provider.name,
        wrapper: new EmailAnalyticsServiceWrapper({
          logName: analytics.logName,
          jobType: analytics.jobType,
          config,
          queries,
          emailProvider: provider,
          stream: analytics.stream,
          jobNames: jobNamesFor(provider.name, analytics.jobNames),
          cursorSeed: {
            ...analytics.cursorSeed,
            providerScope: analytics.providerScope(provider.name),
          },
          metrics,
          createEventProcessor: () => analytics.createEventProcessor(provider.name),
        }),
        hasRecentSends: () =>
          queries.hasProviderSendsSince(providerSends, new Date(Date.now() - PROVIDER_DRAIN_MS)),
      };
    };
    return new EmailAnalyticsPipeline({
      active: forProvider(emailProviders.active),
      others: emailProviders.others.map(forProvider),
      logging,
    });
  };

  newsletters = createPipeline({
    logName: 'newsletters',
    jobType: EmailAnalyticsFetchLatestJob.type,
    stream: 'newsletters',
    jobNames: {
      latestNonOpened: 'email-analytics-latest-others',
      missing: 'email-analytics-missing',
      latestOpened: 'email-analytics-latest-opened',
      scheduled: 'email-analytics-scheduled',
    },
    cursorSeed: {
      tableName: 'email_recipients',
      eventColumns: {
        delivered: 'delivered_at',
        opened: 'opened_at',
        failed: 'failed_at',
      },
    },
    providerScope: (provider) => ({ kind: 'batch-provider', provider, batchIdColumn: 'batch_id' }),
    providerSends: (provider) => ({
      tableName: 'email_batches',
      sentAtColumn: 'created_at',
      providerScope: { kind: 'provider-column', provider, column: 'email_provider' },
    }),
    // Newsletter events carry the email id, so one processor serves every provider
    createEventProcessor: () =>
      new NewsletterEmailAnalyticsBatchProcessor({
        config,
        emailEventProcessor: newsletterEmailEventProcessor,
        prometheusClient,
        queries,
      }),
  });

  automations = createPipeline({
    logName: 'automations',
    jobType: EmailAnalyticsAutomationFetchLatestJob.type,
    stream: 'automations',
    jobNames: {
      latestNonOpened: 'email-analytics-automation-latest-others',
      missing: 'email-analytics-automation-missing',
      latestOpened: 'email-analytics-automation-latest-opened',
      scheduled: 'email-analytics-automation-scheduled',
    },
    cursorSeed: {
      tableName: 'automated_email_recipients',
      eventColumns: {
        delivered: 'delivered_at',
        opened: 'opened_at',
      },
    },
    providerScope: (provider) => ({
      kind: 'provider-message-id',
      column: AUTOMATION_MESSAGE_ID_COLUMNS[provider],
    }),
    providerSends: (provider) => ({
      tableName: 'automated_email_recipients',
      sentAtColumn: 'created_at',
      providerScope: {
        kind: 'provider-message-id',
        column: AUTOMATION_MESSAGE_ID_COLUMNS[provider],
      },
    }),
    createEventProcessor: (provider) =>
      new AutomationEmailAnalyticsBatchProcessor({ automationsApi, provider }),
  });

  gifts = createPipeline({
    logName: 'gifts',
    jobType: EmailAnalyticsGiftFetchLatestJob.type,
    stream: 'gifts',
    jobNames: {
      latestNonOpened: 'email-analytics-gifts-latest-others',
      missing: 'email-analytics-gifts-missing',
      latestOpened: 'email-analytics-gifts-latest-opened',
      scheduled: 'email-analytics-gifts-scheduled',
    },
    cursorSeed: {
      tableName: 'gift_deliveries',
      eventColumns: {
        delivered: 'outcome_at',
        failed: 'outcome_at',
      },
    },
    providerScope: (provider) => ({ kind: 'provider-column', provider, column: 'email_provider' }),
    providerSends: (provider) => ({
      tableName: 'gift_deliveries',
      sentAtColumn: 'email_sent_at',
      providerScope: { kind: 'provider-column', provider, column: 'email_provider' },
    }),
    // Gift events are matched by message id, which no two providers share
    createEventProcessor: () => new GiftEmailAnalyticsBatchProcessor({ giftDeliveryService }),
  });

  // Helo's batches are reconciled while Ghost can read from Helo, as the active provider or one
  // still draining
  const heloProvider = [emailProviders.active, ...emailProviders.others].find(
    (provider) => provider.name === 'helo',
  );
  broadcastReconciler = new HeloBroadcastReconciler({
    knex: db.knex,
    getBatchOutcomes: () => heloProvider?.batchOutcomes ?? null,
    eventProcessor: new NewsletterEmailAnalyticsBatchProcessor({
      config,
      emailEventProcessor: newsletterEmailEventProcessor,
      prometheusClient,
      queries,
    }),
    logging,
  });

  registerShutdownTasks(ghostServer);
};
