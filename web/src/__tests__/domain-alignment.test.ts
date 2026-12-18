// web/src/__tests__/domain-alignment.test.ts
// Regression checks ensuring frontend domain models, routes, and three-axis labels match @engenox/contracts.

import fs from 'node:fs';
import path from 'node:path';
import { ConflictType } from '@engenox/contracts/entity/v1/conflict';
import { describe, expect, it } from 'vitest';

const WEB_ROOT = path.resolve(__dirname, '../..');

function readWebFile(relPath: string): string {
  return fs.readFileSync(path.join(WEB_ROOT, relPath), 'utf8');
}

describe('domain & route alignment', () => {
  it('exposes the 5 canonical ConflictType enum values in @engenox/contracts', () => {
    expect(ConflictType[ConflictType.STALE]).toBe('STALE');
    expect(ConflictType[ConflictType.WRONG]).toBe('WRONG');
    expect(ConflictType[ConflictType.MISSING]).toBe('MISSING');
    expect(ConflictType[ConflictType.AMBIGUOUS]).toBe('AMBIGUOUS');
    expect(ConflictType[ConflictType.COMPETITOR_DISTORTION]).toBe('COMPETITOR_DISTORTION');
  });

  it('uses canonical ConflictType values in conflicts/page.tsx without legacy placeholders', () => {
    const source = readWebFile('src/app/(dashboard)/conflicts/page.tsx');
    expect(source).toContain("@engenox/contracts/entity/v1/conflict");
    expect(source).toContain("'STALE'");
    expect(source).toContain("'WRONG'");
    expect(source).toContain("'MISSING'");
    expect(source).toContain("'AMBIGUOUS'");
    expect(source).toContain("'COMPETITOR_DISTORTION'");
    expect(source).not.toMatch(/conflictType:\s*'(missing|conflicting|outdated|hallucinated)'/);
  });

  it('uses canonical three-axis escalation ledger labels in interventions/[id]/page.tsx', () => {
    const source = readWebFile('src/app/(dashboard)/interventions/[id]/page.tsx');
    expect(source).toContain('calibrationCoverage');
    expect(source).toContain('humanApprovalRate');
    expect(source).toContain('pooledOverlap');
    expect(source).toContain('Calibration Coverage');
    expect(source).toContain('Human Approval Rate');
    expect(source).toContain('Pooled Overlap');
    expect(source).not.toContain('threeAxis: { safety:');
  });

  it('uses direct route-group paths without broken /dashboard/<subpage> prefixes', () => {
    const layoutSource = readWebFile('src/app/(dashboard)/layout.tsx');
    const dashboardSource = readWebFile('src/app/(dashboard)/dashboard/page.tsx');
    expect(layoutSource).not.toMatch(/\/dashboard\/(perception|conflicts|interventions|consent|brand-card|report|competitors|settings)/);
    expect(dashboardSource).not.toMatch(/\/dashboard\/(perception|conflicts|interventions|consent|brand-card|report|competitors|settings)/);
    expect(dashboardSource).not.toMatch(/'use client'[\s\S]*async function\s+\w+\(/);
  });
});
