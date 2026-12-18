import { test as base, Page } from '@playwright/test';
import { LoginPage, DashboardPage, ConflictsPage, InterventionDetailPage, ConsentPage, ToastNotifications } from './page-objects';

type Fixtures = {
  loginPage: LoginPage;
  dashboardPage: DashboardPage;
  conflictsPage: ConflictsPage;
  interventionPage: InterventionDetailPage;
  consentPage: ConsentPage;
  toasts: ToastNotifications;
  authenticatedPage: Page;
};

export const test = base.extend<Fixtures>({
  loginPage: async ({ page }, use) => {
    await use(new LoginPage(page));
  },
  dashboardPage: async ({ page }, use) => {
    await use(new DashboardPage(page));
  },
  conflictsPage: async ({ page }, use) => {
    await use(new ConflictsPage(page));
  },
  interventionPage: async ({ page }, use) => {
    await use(new InterventionDetailPage(page));
  },
  consentPage: async ({ page }, use) => {
    await use(new ConsentPage(page));
  },
  toasts: async ({ page }, use) => {
    await use(new ToastNotifications(page));
  },
  authenticatedPage: async ({ page }, use) => {
    await page.goto('/api/auth/login?redirect=/dashboard');
    await page.waitForURL('/dashboard*');
    await use(page);
  },
});

export { expect } from '@playwright/test';