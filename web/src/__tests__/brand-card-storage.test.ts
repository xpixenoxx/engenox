// web/src/__tests__/brand-card-storage.test.ts
// Unit tests for Brand Card buyer query defaults and legacy localStorage profile hydration.

import { describe, expect, it } from 'vitest';
import { buildDefaultBuyerQueries } from '@/lib/brand-card-storage';

describe('brand-card-storage', () => {
  it('generates unbranded service discovery, branded overview, and competitor comparison queries', () => {
    const queries = buildDefaultBuyerQueries(
      { name: 'Giva', industry: 'D2C Jewellery' },
      ['CaratLane', 'BlueStone'],
    );

    expect(queries).toHaveLength(3);
    // Query 1 must be unbranded (contains industry, does NOT contain brand name)
    expect(queries[0]).toContain('D2C Jewellery');
    expect(queries[0]?.toLowerCase()).not.toContain('giva');

    // Query 2 is branded capabilities
    expect(queries[1]).toContain('Giva');

    // Query 3 includes tracked competitors when provided
    expect(queries[2]).toContain('Giva');
    expect(queries[2]).toContain('CaratLane');
    expect(queries[2]).toContain('BlueStone');
  });

  it('generates alternative competitor query when no competitors are tracked yet', () => {
    const queries = buildDefaultBuyerQueries({ name: 'Pixenox', industry: 'AI Engineering' });
    expect(queries).toHaveLength(3);
    expect(queries[2]).toContain('alternatives to Pixenox');
  });
});
