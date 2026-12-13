import { Job } from '../../jobs-service/job';

/** Reads the failures and suppressions of finished Helo broadcasts. See HeloBroadcastReconciler */
export default class HeloBroadcastReconcileJob extends Job {
  static type = 'email-analytics-helo-broadcast-reconcile';
}
