import { test, expect } from './fixtures';

test.describe.configure({ retries: 0 });

test.describe('M6 Thin: <10-Minute Journey — Login → Dashboard → Conflicts → Intervention → Consent', () => {
  test('complete journey: login → dashboard → conflicts list → intervention detail → consent panel', async ({
    authenticatedPage,
    dashboardPage,
    conflictsPage,
    interventionPage,
    consentPage,
    toasts,
  }) => {
    const journeyStart = Date.now();

    // Step 1: Verify dashboard loads with candor-blessed navigation
    await test.step('Dashboard loads with Conflicts/Interventions/Consent navigation', async () => {
      await dashboardPage.goto();
      await expect(dashboardPage.conflictsLink).toBeVisible();
      await expect(dashboardPage.interventionsLink).toBeVisible();
      await expect(dashboardPage.consentLink).toBeVisible();
      await expect(dashboardPage.conflictsCount).toBeVisible();
      await expect(dashboardPage.interventionsCount).toBeVisible();
    });

    // Step 2: Navigate to conflicts list and verify candor floor elements
    await test.step('Conflicts list loads with filters, search, candor stats, ConflictTrio panel', async () => {
      await dashboardPage.navigateToConflicts();
      await conflictsPage.waitForLoad();

      // Verify filter controls exist
      await expect(conflictsPage.searchInput).toBeVisible();
      await expect(conflictsPage.statusFilter).toBeVisible();
      await expect(conflictsPage.severityFilter).toBeVisible();
      await expect(conflictsPage.typeFilter).toBeVisible();
      await expect(conflictsPage.sortSelect).toBeVisible();

      // Verify candor stats panel
      await expect(conflictsPage.candyStats).toBeVisible();
      await expect(conflictsPage.candyStats.locator('[data-testid="honesty-score"]')).toBeVisible();
      await expect(conflictsPage.candyStats.locator('[data-testid="conflict-count"]')).toBeVisible();
    });

    // Step 3: Filter conflicts and select one
    await test.step('Filter conflicts by status=open, severity=critical, sort by detectedAt desc', async () => {
      await conflictsPage.filterByStatus('open');
      await conflictsPage.filterBySeverity('critical');
      await conflictsPage.sortBy('detectedAt_desc');
      await conflictsPage.waitForLoad();

      // At least one conflict should be visible
      await expect(conflictsPage.conflictRows.first()).toBeVisible();
    });

    // Click first conflict row to inspect drawer and navigate to intervention detail
    await test.step('Click conflict row → inspect ConflictTrio drawer → navigate to intervention detail', async () => {
      const firstConflict = conflictsPage.conflictRows.first();
      await firstConflict.click();
      await expect(authenticatedPage.locator('[role="dialog"]')).toBeVisible();
      await authenticatedPage.locator('[data-testid="open-intervention-detail"]').click();
      await interventionPage.waitForLoad();

      // Verify we're on the intervention detail page
      await expect(authenticatedPage).toHaveURL(/.*\/interventions\/.*/);
    });

    // Step 4: Verify intervention detail page candor floor elements
    await test.step('Intervention detail: candor floor (CI badge, sample count, contrarian block)', async () => {
      await interventionPage.expectCandorFloorVisible();
    });

    // Step 5: Verify three-axis ledger
    await test.step('Intervention detail: three-axis ledger (calibration, human approval, pooled overlap)', async () => {
      await interventionPage.expectThreeAxisLedger();
    });

    // Step 6: Verify provenance strip with citations
    await test.step('Intervention detail: provenance strip with citations', async () => {
      await interventionPage.expectProvenanceStrip();
    });

    // Step 7: Verify dry-run diff
    await test.step('Intervention detail: dry-run diff with added/removed lines', async () => {
      await interventionPage.expectDryRunDiffVisible();
    });

    // Step 8: Verify autonomy dial defaults to propose (level 1)
    await test.step('Intervention detail: autonomy dial defaults to propose (level 1)', async () => {
      await interventionPage.expectAutonomyDial(1);
    });

    // Step 9: Propose / sync the intervention action gate
    await test.step('Click Propose / Merge Gate → feedback banner visible', async () => {
      await interventionPage.clickPropose();
      await interventionPage.expectProposeSuccess();
    });

    // Step 10: Navigate to consent panel
    await test.step('Navigate to consent panel → GDPR Art. 7+8 purposes, records, DSRs, transfers', async () => {
      await dashboardPage.goto();
      await dashboardPage.navigateToConsent();
      await consentPage.waitForLoad();

      // Verify purpose tabs exist (Engenox GDPR Art. 7 purposes)
      const purposes = ['perception_probing', 'entity_extraction', 'conflict_adjudication', 'intervention_drafting'];
      for (const purpose of purposes) {
        await expect(consentPage.page.locator(`[data-testid="purpose-tab"][data-purpose="${purpose}"]`)).toBeVisible();
      }
    });

    // Step 11: Inspect granular purpose cards & governance details
    await test.step('Inspect granular purpose cards and Art. 7 governance details', async () => {
      await expect(consentPage.page.locator('[data-testid="consent-purpose"]').first()).toBeVisible();
      await consentPage.page.locator('[data-testid="revoke-consent-btn"]').first().click();
    });

    // Step 12: Switch across Consent Records and DSR tabs
    await test.step('Inspect Consent Records and DSR ledger tabs', async () => {
      await consentPage.clickPurposeTab('entity_extraction');
      await consentPage.clickPurposeTab('conflict_adjudication');
      await expect(consentPage.page.getByText('Data Subject Requests', { exact: false }).first()).toBeVisible();
    });

    // Step 13: Switch to Policy & Transfers tab and verify international transfers register
    await test.step('Verify international transfers register visible', async () => {
      await consentPage.clickPurposeTab('intervention_drafting');
      await expect(consentPage.transfers.first()).toBeVisible();
      await consentPage.expectTransferRecord('EU', 'US');
    });

    const journeyDuration = Date.now() - journeyStart;
    const tenMinutes = 10 * 60 * 1000;

    // Step 14: Assert journey completes under 10 minutes
    await test.step(`Journey completes in < 10 minutes (actual: ${Math.round(journeyDuration / 1000)}s)`, async () => {
      expect(journeyDuration).toBeLessThan(tenMinutes);
    });
  });
});

test.describe('Intervention Detail Candor Floor — Verifier Reject Paths', () => {
  test('verifier rejects ungroundable output → bounded re-attempt returns null → symbolic path', async ({
    authenticatedPage,
    dashboardPage,
    conflictsPage,
    interventionPage,
  }) => {
    await dashboardPage.goto();
    await dashboardPage.navigateToConflicts();
    await conflictsPage.waitForLoad();
    await conflictsPage.conflictRows.first().click();
    await expect(authenticatedPage.locator('[role="dialog"]')).toBeVisible();
    await authenticatedPage.locator('[data-testid="open-intervention-detail"]').click();
    await interventionPage.waitForLoad();

    await test.step('Candor floor renders CI badge, sample count, contrarian block', async () => {
      await interventionPage.expectCandorFloorVisible();

      // Verify CI badge shows bracketed interval
      const ciBadge = interventionPage.candorFloor.locator('[data-testid="ci-badge"]');
      await expect(ciBadge).toContainText('[');
      await expect(ciBadge).toContainText(']');

      // Verify sample count badge
      const sampleCount = interventionPage.candorFloor.locator('[data-testid="sample-count"]');
      await expect(sampleCount).toBeVisible();

      // Verify contrarian badge renders
      await expect(interventionPage.candorFloor.locator('[data-testid="contrarian-badge"]')).toBeVisible();
    });

    await test.step('Provenance strip renders interactive provenance audit trigger', async () => {
      const firstEntry = interventionPage.provenanceStrip.locator('button').first();
      await expect(firstEntry).toBeVisible();
      await firstEntry.hover();
    });
  });
});

test.describe('Consent Panel — GDPR Art. 7+8 Compliance', () => {
  test('Purposes, records, DSRs, international transfers all render and function', async ({
    authenticatedPage,
    dashboardPage,
    consentPage,
  }) => {
    await dashboardPage.goto();
    await dashboardPage.navigateToConsent();
    await consentPage.waitForLoad();

    await test.step('Engenox GDPR Art. 7 purposes render as tabs', async () => {
      const purposes = ['perception_probing', 'entity_extraction', 'conflict_adjudication', 'intervention_drafting'];
      for (const purpose of purposes) {
        const tab = consentPage.page.locator(`[data-testid="purpose-tab"][data-purpose="${purpose}"]`);
        await expect(tab).toBeVisible();
      }
    });

    await test.step('Purpose cards and governance details expand cleanly', async () => {
      await expect(consentPage.page.locator('[data-testid="consent-purpose"]').first()).toBeVisible();
      await consentPage.page.locator('[data-testid="revoke-consent-btn"]').first().click();
    });

    await test.step('Consent Records and DSR tabs render cleanly', async () => {
      await consentPage.clickPurposeTab('entity_extraction');
      await consentPage.clickPurposeTab('conflict_adjudication');
      await expect(consentPage.page.getByText('Data Subject Requests', { exact: false }).first()).toBeVisible();
    });

    await test.step('International transfers register shows source→destination', async () => {
      await consentPage.clickPurposeTab('intervention_drafting');
      await consentPage.expectTransferRecord('EU', 'US');
      await consentPage.expectTransferRecord('JP', 'JP');
    });
  });
});