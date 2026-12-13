import * as postAnalyticsSel from '@tryghost/test-data/selectors/post-analytics';
import { AdminPage } from '@/admin-pages';
import { Locator, Page } from '@playwright/test';

/** The Newsletter tab of a post's analytics: how its email performed */
export class PostAnalyticsNewsletterPage extends AdminPage {
  readonly sentKpi: Locator;
  readonly openedKpi: Locator;

  constructor(page: Page) {
    super(page);
    this.pageUrl = '/ghost/#/posts/analytics';

    this.sentKpi = page.getByTestId(postAnalyticsSel.newsletterSentKpi);
    this.openedKpi = page.getByTestId(postAnalyticsSel.newsletterOpenedKpi);
  }

  async gotoForPost(postId: string) {
    await this.goto(`/ghost/#/posts/analytics/${postId}/newsletter`);
  }
}
