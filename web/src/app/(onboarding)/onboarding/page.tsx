'use client';
// web/src/app/(onboarding)/onboarding/page.tsx
// Onboarding — 4-step validated flow: Brand → Buyer Queries → Consent Panel → Autonomy Dial

import * as React from 'react';
import { Suspense } from 'react';
import { DialSliderCard, Panel, PanelDivider, PanelSection } from '@engenox/design-system/patterns';
import { Badge, Button, Input, Progress, Select, Item as SelectItem } from '@engenox/design-system/primitives';
import { clsx } from 'clsx';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle,
  Globe,
  Plus,
  Search,
  Shield,
  Trash2,
  Users,
  Zap,
} from 'lucide-react';
import { saveBrandCardToKG } from '@/lib/brand-card-storage';
import {
  normalizeWebsiteUrl,
  saveCompetitorStateToKG,
  type CompetitorProfile,
} from '@/lib/competitor-benchmark';
import {
  hasErrors,
  validateBrandStep,
  validateBrandWebsite,
  validateConsentStep,
  validateQueriesStep,
  type BrandValidationErrors,
  type BrandValidationField,
  type ConsentValidationErrors,
  type QueriesValidationResult,
} from '@/lib/onboarding-validation';

const steps = [
  { key: 'brand', label: 'Brand', icon: Globe, description: 'Configure your entity identity' },
  { key: 'queries', label: 'Buyer Queries', icon: Search, description: 'Define questions buyers ask AI' },
  { key: 'consent', label: 'Consent Panel', icon: Users, description: 'Set up human evaluation panel' },
  { key: 'dial', label: 'Autonomy Dial', icon: Zap, description: 'Configure intervention autonomy' },
];

interface OnboardingData {
  brand: {
    name: string;
    type: string;
    website: string;
    description: string;
    founded: string;
    founders: string;
    employees: string;
    industry: string;
    hq: string;
  };
  queries: string[];
  competitors: Array<{ name: string; website: string }>;
  consent: {
    minPanelists: number;
    evaluationDays: number;
    blindMode: boolean;
    selfSelect: boolean;
  };
  dial: {
    level: 0 | 1 | 2 | 3;
    dryRun: boolean;
  };
}

const initialData: OnboardingData = {
  brand: {
    name: '',
    type: 'Organization',
    website: '',
    description: '',
    founded: '',
    founders: '',
    employees: '1-10',
    industry: '',
    hq: '',
  },
  queries: ['', '', ''],
  competitors: [
    { name: '', website: '' },
    { name: '', website: '' },
    { name: '', website: '' },
  ],
  consent: {
    minPanelists: 3,
    evaluationDays: 7,
    blindMode: true,
    selfSelect: false,
  },
  dial: {
    level: 1,
    dryRun: true,
  },
};

function StepIndicator({ currentStep }: { currentStep: number }) {
  return (
    <div className="flex items-center justify-between mb-8">
      <Progress value={(currentStep / (steps.length - 1)) * 100} className="flex-1 h-1.5 max-w-md" />
      <div className="flex items-center gap-2 ml-4">
        {steps.map((step, i) => (
          <div key={step.key} className="flex items-center gap-2">
            <div
              className={clsx(
                'w-8 h-8 rounded-full flex items-center justify-center text-body-xs font-medium transition-all',
                i < currentStep
                  ? 'bg-success text-white'
                  : i === currentStep
                    ? 'bg-brand text-white'
                    : 'bg-surface-muted text-text-muted',
              )}
            >
              {i < currentStep ? <Check className="h-4 w-4" /> : <span>{i + 1}</span>}
            </div>
            {i !== steps.length - 1 && (
              <div
                className={clsx(
                  'w-16 h-0.5 hidden sm:block transition-colors',
                  i < currentStep ? 'bg-success' : 'bg-border',
                )}
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function BrandStep({
  data,
  errors,
  touched,
  showAllErrors,
  onChange,
  onBlurField,
}: {
  data: OnboardingData['brand'];
  errors: BrandValidationErrors;
  touched: Partial<Record<BrandValidationField, boolean>>;
  showAllErrors: boolean;
  onChange: (patch: Partial<OnboardingBrandFieldValue>) => void;
  onBlurField: (field: BrandValidationField) => void;
}) {
  const errFor = (field: BrandValidationField): string | undefined =>
    showAllErrors || touched[field] ? errors[field] : undefined;

  const nameErr = errFor('name');
  const typeErr = errFor('type');
  const websiteErr = errFor('website');
  const descErr = errFor('description');
  const foundedErr = errFor('founded');
  const foundersErr = errFor('founders');
  const employeesErr = errFor('employees');
  const industryErr = errFor('industry');
  const hqErr = errFor('hq');

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection
        title="Brand Identity"
        description="Your entity attributes — used across all perception probes"
      >
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <Input
            label="Entity Name *"
            value={data.name}
            onChange={(e) => {
              onBlurField('name');
              onChange({ name: e.target.value });
            }}
            onBlur={() => onBlurField('name')}
            placeholder="e.g., Giva or Engenox"
            helperText="Primary display name across all AI surfaces"
            {...(nameErr ? { errorText: nameErr } : {})}
            required
          />
          <div>
            <Select
              label="Entity Type *"
              value={data.type}
              onValueChange={(v) => {
                onBlurField('type');
                onChange({ type: v });
              }}
              required
            >
              <SelectItem value="Organization">Organization</SelectItem>
              <SelectItem value="Product">Product</SelectItem>
              <SelectItem value="Brand">Brand</SelectItem>
              <SelectItem value="Person">Person</SelectItem>
            </Select>
            {typeErr && (
              <p className="mt-1.5 text-body-xs text-critical" role="alert">
                {typeErr}
              </p>
            )}
          </div>
          <Input
            label="Website *"
            type="text"
            value={data.website}
            onChange={(e) => {
              onBlurField('website');
              onChange({ website: e.target.value });
            }}
            onBlur={() => onBlurField('website')}
            placeholder="https://web.giva.co"
            helperText="Canonical domain or URL (e.g., https://web.giva.co)"
            {...(websiteErr ? { errorText: websiteErr } : {})}
            required
          />
          <Input
            label="Description *"
            value={data.description}
            onChange={(e) => {
              onBlurField('description');
              onChange({ description: e.target.value });
            }}
            onBlur={() => onBlurField('description')}
            placeholder="Direct-to-consumer silver and lab-grown diamond jewellery brand"
            helperText="One complete sentence (min 15 chars, 3 words)"
            {...(descErr ? { errorText: descErr } : {})}
            required
          />
        </div>
        <PanelDivider className="my-6" />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <Input
            label="Founded"
            value={data.founded}
            onChange={(e) => {
              onBlurField('founded');
              onChange({ founded: e.target.value });
            }}
            onBlur={() => onBlurField('founded')}
            placeholder="2019 or 2019-06-01"
            helperText="Optional — YYYY or YYYY-MM-DD"
            {...(foundedErr ? { errorText: foundedErr } : {})}
          />
          <Input
            label="Founders"
            value={data.founders}
            onChange={(e) => {
              onBlurField('founders');
              onChange({ founders: e.target.value });
            }}
            onBlur={() => onBlurField('founders')}
            placeholder="Ishendra Agarwal, Sachin Shetty"
            helperText="Optional — comma-separated full names"
            {...(foundersErr ? { errorText: foundersErr } : {})}
          />
          <Input
            label="Employees"
            value={data.employees}
            onChange={(e) => {
              onBlurField('employees');
              onChange({ employees: e.target.value });
            }}
            onBlur={() => onBlurField('employees')}
            placeholder="1-10 or 50+"
            helperText="Optional — number or range (e.g., 1-10, 50+)"
            {...(employeesErr ? { errorText: employeesErr } : {})}
          />
          <Input
            label="Industry"
            value={data.industry}
            onChange={(e) => {
              onBlurField('industry');
              onChange({ industry: e.target.value });
            }}
            onBlur={() => onBlurField('industry')}
            placeholder="Fine Jewellery / D2C Retail"
            {...(industryErr ? { errorText: industryErr } : {})}
          />
          <Input
            label="Headquarters"
            value={data.hq}
            onChange={(e) => {
              onBlurField('hq');
              onChange({ hq: e.target.value });
            }}
            onBlur={() => onBlurField('hq')}
            placeholder="Bengaluru, India"
            {...(hqErr ? { errorText: hqErr } : {})}
          />
        </div>
      </PanelSection>
    </Panel>
  );
}

function CompetitorsInputPanel({
  competitors,
  onChange,
}: {
  competitors: OnboardingData['competitors'];
  onChange: (next: OnboardingData['competitors']) => void;
}) {
  const updateSlot = (idx: number, patch: { name?: string; website?: string }) => {
    const next = competitors.map((c, i) => (i === idx ? { ...c, ...patch } : c));
    onChange(next);
  };

  const competitorRows = competitors.map((comp, idx) => ({
    slotKey: `competitor-slot-${idx + 1}`,
    comp,
    idx,
  }));

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection
        title="Tracked Competitors (up to 3)"
        description="Optional — persisted to your Knowledge Graph for comparison queries & citation gap analysis"
      >
        <div className="space-y-3">
          {competitorRows.map(({ slotKey, comp, idx }) => (
            <div key={slotKey} className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Input
                label={`Competitor ${idx + 1} Name`}
                value={comp.name}
                onChange={(e) => updateSlot(idx, { name: e.target.value })}
                placeholder={idx === 0 ? 'e.g., CaratLane' : idx === 1 ? 'e.g., BlueStone' : 'e.g., Tanishq'}
              />
              <Input
                label={`Competitor ${idx + 1} Website`}
                value={comp.website}
                onChange={(e) => updateSlot(idx, { website: e.target.value })}
                placeholder="https://competitor.com"
              />
            </div>
          ))}
        </div>
      </PanelSection>
    </Panel>
  );
}

type OnboardingBrandFieldValue = OnboardingData['brand'];

function QueriesStep({
  data,
  brandName,
  validation,
  touched,
  showAllErrors,
  onChange,
  onBlurIndex,
}: {
  data: OnboardingData['queries'];
  brandName: string;
  validation: QueriesValidationResult;
  touched: Record<number, boolean>;
  showAllErrors: boolean;
  onChange: (data: OnboardingData['queries']) => void;
  onBlurIndex: (idx: number) => void;
}) {
  const brandLabel = brandName.trim() || 'your brand';

  const templates = [
    {
      name: 'SaaS / B2B',
      queries: [
        `What does ${brandLabel} do and who is it for?`,
        `How does ${brandLabel} compare to competitors?`,
        `What is ${brandLabel} pricing and security posture?`,
        `What integrations does ${brandLabel} support?`,
      ],
    },
    {
      name: 'E-commerce',
      queries: [
        `Who sells the best products in ${brandLabel}'s category?`,
        `Is ${brandLabel} trusted and authentic for online orders?`,
        `What is ${brandLabel}'s product quality and return policy?`,
        `Compare ${brandLabel} vs top competing brands`,
      ],
    },
    {
      name: 'Professional Services',
      queries: [
        `What core services does ${brandLabel} deliver?`,
        `Who founded ${brandLabel} and what is its track record?`,
        `What makes ${brandLabel} different from alternatives?`,
        `What are notable ${brandLabel} client outcomes?`,
      ],
    },
  ];

  const queryRows = data.map((query, i) => ({
    rowKey: `onboarding-query-${i + 1}`,
    query,
    i,
  }));

  return (
    <>
      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Buyer Queries"
          description="Questions your buyers ask AI systems. Enter at least 1 complete question (min 10 chars, 3 words)."
        >
          <div className="space-y-4">
            {queryRows.map(({ rowKey, query, i }) => {
              const itemErr = showAllErrors || touched[i] ? validation.itemErrors[i] : undefined;
              return (
                <div key={rowKey} className="flex items-start gap-3">
                  <span className="text-body-xs text-text-muted font-mono w-6 pt-3">
                    {i + 1}.
                  </span>
                  <Input
                    value={query}
                    onChange={(e) => {
                      onBlurIndex(i);
                      const newData = [...data];
                      newData[i] = e.target.value;
                      onChange(newData);
                    }}
                    onBlur={() => onBlurIndex(i)}
                    placeholder={`Query ${i + 1}: e.g., "Who are the best alternatives to ${brandLabel}?"`}
                    className="flex-1"
                    {...(itemErr ? { errorText: itemErr } : {})}
                  />
                  {data.length > 1 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="mt-1 text-text-muted hover:text-critical"
                      aria-label={`Remove query ${i + 1}`}
                      onClick={() => onChange(data.filter((_, idx) => idx !== i))}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              );
            })}

            {showAllErrors && validation.formError && (
              <p className="text-body-xs text-critical" role="alert">
                {validation.formError}
              </p>
            )}

            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onChange([...data, ''])}
              className="w-full sm:w-auto"
            >
              <Plus className="h-4 w-4 mr-2" />
              Add Another Query
            </Button>
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Query Templates"
          description={`Quick-start buyer questions tailored for ${brandLabel}`}
        >
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {templates.map((template) => (
              <Button
                key={template.name}
                type="button"
                variant="secondary"
                size="md"
                className="h-28 flex flex-col items-start justify-center gap-1.5 p-4 text-left"
                onClick={() => onChange(template.queries.slice(0, 3))}
              >
                <h4 className="font-medium text-text">{template.name}</h4>
                <p className="text-body-xs text-text-muted">
                  Apply {template.queries.slice(0, 3).length} queries for {brandLabel}
                </p>
              </Button>
            ))}
          </div>
        </PanelSection>
      </Panel>
    </>
  );
}

function ConsentStep({
  data,
  errors,
  touched,
  showAllErrors,
  onChange,
  onBlurField,
}: {
  data: OnboardingData['consent'];
  errors: ConsentValidationErrors;
  touched: { minPanelists?: boolean; evaluationDays?: boolean };
  showAllErrors: boolean;
  onChange: (data: Partial<OnboardingData['consent']>) => void;
  onBlurField: (field: 'minPanelists' | 'evaluationDays') => void;
}) {
  const minErr = showAllErrors || touched.minPanelists ? errors.minPanelists : undefined;
  const daysErr = showAllErrors || touched.evaluationDays ? errors.evaluationDays : undefined;

  return (
    <Panel variant="outlined" density="comfortable">
      <PanelSection
        title="Consent Panel Configuration"
        description="Human evaluators provide calibrated ground truth. Required for MVP candor floor."
      >
        <div className="space-y-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <Input
              label="Minimum Panelists per Cycle *"
              type="number"
              value={Number.isNaN(data.minPanelists) ? '' : data.minPanelists}
              onChange={(e) => {
                onBlurField('minPanelists');
                onChange({
                  minPanelists:
                    e.target.value === '' ? Number.NaN : Number.parseInt(e.target.value, 10),
                });
              }}
              onBlur={() => onBlurField('minPanelists')}
              min={3}
              max={20}
              helperText="Whole number between 3 and 20"
              {...(minErr ? { errorText: minErr } : {})}
            />
            <Input
              label="Evaluation Deadline (days) *"
              type="number"
              value={Number.isNaN(data.evaluationDays) ? '' : data.evaluationDays}
              onChange={(e) => {
                onBlurField('evaluationDays');
                onChange({
                  evaluationDays:
                    e.target.value === '' ? Number.NaN : Number.parseInt(e.target.value, 10),
                });
              }}
              onBlur={() => onBlurField('evaluationDays')}
              min={1}
              max={30}
              helperText="Whole number between 1 and 30 days"
              {...(daysErr ? { errorText: daysErr } : {})}
            />
          </div>

          <div className="space-y-4">
            <div className="flex items-center justify-between p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <div>
                <p className="font-medium text-text">Blind Evaluation Mode</p>
                <p className="text-body-xs text-text-muted">
                  Hide brand identity from panelists during evaluation
                </p>
              </div>
              <input
                type="checkbox"
                checked={data.blindMode}
                onChange={(e) => onChange({ blindMode: e.target.checked })}
                className="h-4 w-4 rounded border-border text-brand focus:ring-brand"
                aria-label="Blind Evaluation Mode"
              />
            </div>

            <div className="flex items-center justify-between p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <div>
                <p className="font-medium text-text">Require Explicit Consent</p>
                <p className="text-body-xs text-text-muted">
                  Panelists must consent before each evaluation cycle (always enforced)
                </p>
              </div>
              <input
                type="checkbox"
                checked={true}
                readOnly
                disabled
                className="h-4 w-4 rounded border-border text-brand focus:ring-brand"
                aria-label="Require Explicit Consent"
              />
            </div>

            <div className="flex items-center justify-between p-4 bg-surface-muted/50 rounded-lg border border-border/50">
              <div>
                <p className="font-medium text-text">Panelist Self-Selection</p>
                <p className="text-body-xs text-text-muted">
                  Allow panelists to choose which queries to evaluate
                </p>
              </div>
              <input
                type="checkbox"
                checked={data.selfSelect}
                onChange={(e) => onChange({ selfSelect: e.target.checked })}
                className="h-4 w-4 rounded border-border text-brand focus:ring-brand"
                aria-label="Panelist Self-Selection"
              />
            </div>
          </div>

          <div className="p-4 bg-brand/5 border border-brand/20 rounded-lg">
            <p className="text-body-sm text-brand font-medium flex items-center gap-2">
              <Shield className="h-4 w-4" />
              MVP Requirement: Minimum 3 consented panelists for Starter tier.
              Concierge add-on seeds your first 5 panelists.
            </p>
          </div>
        </div>
      </PanelSection>
    </Panel>
  );
}

function DialStep({
  data,
  brand,
  primaryQuery,
  competitors,
  onChange,
}: {
  data: OnboardingData['dial'];
  brand: OnboardingData['brand'];
  primaryQuery: string;
  competitors: string[];
  onChange: (data: Partial<OnboardingData['dial']>) => void;
}) {
  const [probeState, setProbeState] = React.useState<{
    loading: boolean;
    result?: { live?: boolean; presence?: string; confidence?: number; error?: string };
  }>({ loading: false });

  const runFastPartialProbe = async () => {
    setProbeState({ loading: true });
    const siteCheck = validateBrandWebsite(brand.website);
    try {
      const res = await fetch('/api/perception', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fastPartial: true,
          surface: 'GEMINI',
          brandName: brand.name.trim(),
          ...(siteCheck.ok ? { brandWebsite: siteCheck.normalized } : {}),
          ...(primaryQuery.trim() ? { query: primaryQuery.trim() } : {}),
          ...(competitors.length > 0 ? { competitors } : {}),
        }),
      });
      const json = (await res.json()) as {
        live?: boolean;
        presence?: string;
        confidence?: number;
        error?: string;
      };
      setProbeState({ loading: false, result: json });
    } catch (err) {
      setProbeState({
        loading: false,
        result: {
          live: false,
          error: err instanceof Error ? err.message : 'Fast Partial Probe failed',
        },
      });
    }
  };

  const levels = [
    { level: 0, label: 'Off', desc: 'Observe only. No PRs drafted.', color: 'text-text-muted', locked: false },
    { level: 1, label: 'Co-pilot (MVP Default)', desc: 'Draft PRs. You review and merge in GitHub.', color: 'text-brand', locked: false },
    { level: 2, label: 'Auto-pilot with review (Locked in MVP)', desc: 'Requires 3/3 empirical calibration axes cleared.', color: 'text-text-muted', locked: true },
    {
      level: 3,
      label: 'Full auto-pilot (Locked in MVP)',
      desc: 'Post-MVP graduation — unavailable in Starter MVP.',
      color: 'text-text-muted',
      locked: true,
    },
  ];

  const clampedLevel = (data.level > 1 ? 1 : data.level) as 0 | 1;

  return (
    <div className="space-y-6">
      <DialSliderCard
        value={clampedLevel}
        onChange={(v) => onChange({ level: (v > 1 ? 1 : v) as 0 | 1 })}
        axisStatus={{
          calibrationCleared: false,
          humanApprovalCleared: false,
          pooledOverlapCleared: false,
        }}
        maxAllowedLevel={1}
        allowDenialProbe={false}
        disabled={false}
        dryRunMode={data.dryRun}
        onDryRunToggle={(v) => onChange({ dryRun: v })}
      />

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Dial Levels Explained"
          description="MVP onboarding caps autonomy at Co-pilot — higher tiers unlock only after 3/3 empirical calibration axes pass"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {levels.map((l) => (
              <div
                key={l.level}
                className={clsx(
                  'p-4 rounded-lg border transition-all',
                  l.locked
                    ? 'border-border/40 bg-surface-muted/40 opacity-60'
                    : clampedLevel === l.level
                      ? 'border-brand bg-brand/5'
                      : 'border-border/50',
                )}
              >
                <div className="flex items-center gap-3 mb-2">
                  <span
                    className={clsx(
                      'w-8 h-8 rounded-full flex items-center justify-center font-medium text-sm',
                      !l.locked && clampedLevel === l.level
                        ? 'bg-brand text-white'
                        : 'bg-surface-muted text-text-muted',
                    )}
                  >
                    {l.level}
                  </span>
                  <span className={clsx('font-medium', l.color, !l.locked && clampedLevel === l.level && 'text-brand')}>
                    {l.label}
                  </span>
                </div>
                <p className="text-body-sm text-text-muted">{l.desc}</p>
              </div>
            ))}
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection title="Safety Rails" description="Built-in guardrails prevent unaudited autonomous actions">
          <div className="space-y-3">
            <div className="flex items-center justify-between p-3 bg-surface-muted/50 rounded-lg">
              <div className="flex items-center gap-3">
                <CheckCircle className="h-5 w-5 text-success" />
                <span className="font-medium text-text">Dry-run mode enabled by default</span>
              </div>
              <Badge variant="success" size="xs">
                Active
              </Badge>
            </div>
            <div className="flex items-center justify-between p-3 bg-surface-muted/50 rounded-lg">
              <div className="flex items-center gap-3">
                <Shield className="h-5 w-5 text-brand" />
                <span className="font-medium text-text">
                  Three-axis escalation gate (signal + budget + consent)
                </span>
              </div>
              <Badge variant="outline" size="xs">
                Required
              </Badge>
            </div>
            <div className="flex items-center justify-between p-3 bg-surface-muted/50 rounded-lg">
              <div className="flex items-center gap-3">
                <AlertTriangle className="h-5 w-5 text-warning" />
                <span className="font-medium text-text">Auto-demotion on alert-axis failure</span>
              </div>
              <Badge variant="warning" size="xs">
                Enforced
              </Badge>
            </div>
            <div className="flex items-center justify-between p-3 bg-surface-muted/50 rounded-lg">
              <div className="flex items-center gap-3">
                <CheckCircle className="h-5 w-5 text-success" />
                <span className="font-medium text-text">Conformal CI required for every uplift claim</span>
              </div>
              <Badge variant="success" size="xs">
                Required
              </Badge>
            </div>
            <div className="flex items-center justify-between p-3 bg-surface-muted/50 rounded-lg">
              <div className="flex items-center gap-3">
                <Shield className="h-5 w-5 text-brand" />
                <span className="font-medium text-text">
                  Contrarian block renders on every positive finding
                </span>
              </div>
              <Badge variant="outline" size="xs">
                Candor Floor
              </Badge>
            </div>
          </div>
        </PanelSection>
      </Panel>

      <Panel variant="outlined" density="comfortable">
        <PanelSection
          title="Fast Partial Probe (<90s)"
          description={`Verify live AI perception for ${brand.name.trim() || 'your brand'} before completing setup.`}
        >
          <div className="flex flex-wrap items-center justify-between gap-4">
            <Button
              type="button"
              variant="secondary"
              size="md"
              onClick={() => void runFastPartialProbe()}
              disabled={probeState.loading}
            >
              {probeState.loading ? 'Running Fast Probe...' : 'Run Fast Partial Probe (<90s)'}
            </Button>
            {probeState.result && (
              <div className="text-body-sm">
                {probeState.result.error ? (
                  <span className="text-warning">{probeState.result.error}</span>
                ) : (
                  <span className="text-success font-medium">
                    Probe complete — Presence: {probeState.result.presence ?? 'observed'}
                    {typeof probeState.result.confidence === 'number'
                      ? ` (${Math.round(probeState.result.confidence * 100)}% confidence)`
                      : ''}
                  </span>
                )}
              </div>
            )}
          </div>
        </PanelSection>
      </Panel>
    </div>
  );
}

function OnboardingContent() {
  const [currentStep, setCurrentStep] = React.useState(0);
  const [data, setData] = React.useState<OnboardingData>(initialData);
  const [brandTouched, setBrandTouched] = React.useState<
    Partial<Record<BrandValidationField, boolean>>
  >({});
  const [queriesTouched, setQueriesTouched] = React.useState<Record<number, boolean>>({});
  const [consentTouched, setConsentTouched] = React.useState<{
    minPanelists?: boolean;
    evaluationDays?: boolean;
  }>({});
  const [stepSubmitAttempted, setStepSubmitAttempted] = React.useState<Record<number, boolean>>({});
  const [savingSetup, setSavingSetup] = React.useState(false);

  const brandErrors = React.useMemo(() => validateBrandStep(data.brand), [data.brand]);
  const queriesValidation = React.useMemo(() => validateQueriesStep(data.queries), [data.queries]);
  const consentErrors = React.useMemo(() => validateConsentStep(data.consent), [data.consent]);

  const currentStepInvalidCount = React.useMemo(() => {
    if (currentStep === 0) {
      return Object.values(brandErrors).filter(Boolean).length;
    }
    if (currentStep === 1) {
      const itemErrCount = Object.keys(queriesValidation.itemErrors).length;
      return itemErrCount > 0 ? itemErrCount : queriesValidation.formError ? 1 : 0;
    }
    if (currentStep === 2) {
      return Object.values(consentErrors).filter(Boolean).length;
    }
    return 0;
  }, [currentStep, brandErrors, queriesValidation, consentErrors]);

  const isCurrentStepValid = React.useMemo(() => {
    if (currentStep === 0) {
      return !hasErrors(brandErrors);
    }
    if (currentStep === 1) {
      return !queriesValidation.formError && Object.keys(queriesValidation.itemErrors).length === 0;
    }
    if (currentStep === 2) {
      return !hasErrors(consentErrors as Record<string, string | undefined>);
    }
    return true;
  }, [currentStep, brandErrors, queriesValidation, consentErrors]);

  const handleNext = async () => {
    setStepSubmitAttempted((prev) => ({ ...prev, [currentStep]: true }));
    if (!isCurrentStepValid) {
      return;
    }

    if (currentStep < steps.length - 1) {
      setCurrentStep(currentStep + 1);
      return;
    }

    // Re-validate steps 0-2 before persisting
    if (hasErrors(brandErrors)) {
      setStepSubmitAttempted((prev) => ({ ...prev, 0: true }));
      setCurrentStep(0);
      return;
    }
    if (queriesValidation.formError || Object.keys(queriesValidation.itemErrors).length > 0) {
      setStepSubmitAttempted((prev) => ({ ...prev, 1: true }));
      setCurrentStep(1);
      return;
    }
    if (hasErrors(consentErrors as Record<string, string | undefined>)) {
      setStepSubmitAttempted((prev) => ({ ...prev, 2: true }));
      setCurrentStep(2);
      return;
    }

    setSavingSetup(true);
    try {
      const siteRes = validateBrandWebsite(data.brand.website);
      const cleanBrandUrl = siteRes.ok ? siteRes.normalized : data.brand.website.trim();
      const cleanQueries = data.queries.map((q) => q.trim()).filter(Boolean);
      const cleanCompetitors: CompetitorProfile[] = data.competitors
        .filter((c) => c.name.trim().length > 0)
        .slice(0, 3)
        .map((c, idx) => ({
          id: `comp_onboard_${idx}_${Date.now()}`,
          name: c.name.trim(),
          website: c.website.trim() ? normalizeWebsiteUrl(c.website.trim()) : '',
          industry: data.brand.industry.trim(),
          addedAt: new Date().toISOString(),
        }));

      await saveBrandCardToKG({
        ...data.brand,
        name: data.brand.name.trim(),
        website: cleanBrandUrl,
        description: data.brand.description.trim(),
        founded: data.brand.founded.trim(),
        industry: data.brand.industry.trim(),
        hq: data.brand.hq.trim(),
        founders: data.brand.founders
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        buyerQueries: cleanQueries,
      });

      if (cleanCompetitors.length > 0) {
        await saveCompetitorStateToKG({ competitors: cleanCompetitors }).catch(() => null);
      }

      await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          consentConfig: {
            requireConsent: true,
            allowSelfSelection: data.consent.selfSelect,
            blindMode: data.consent.blindMode,
            minPanelists: data.consent.minPanelists,
            deadlineDays: data.consent.evaluationDays,
            calibrationMethod: 'conformal',
          },
        }),
        signal: AbortSignal.timeout(2000),
      }).catch(() => null);

      // F2 requirement: auto-fire initial <90s fast-partial perception probe on onboarding submit
      await fetch('/api/perception', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fastPartial: true,
          surface: 'GEMINI',
          brandName: data.brand.name.trim(),
          brandWebsite: cleanBrandUrl,
          query: cleanQueries[0] ?? `What does ${data.brand.name.trim()} do?`,
          competitors: cleanCompetitors.map((c) => c.name),
        }),
        signal: AbortSignal.timeout(15000),
      }).catch(() => null);

      window.location.href = '/dashboard';
    } finally {
      setSavingSetup(false);
    }
  };

  const handleBack = () => {
    if (currentStep > 0) {
      setCurrentStep(currentStep - 1);
    }
  };

  const isFirstStep = currentStep === 0;
  const isLastStep = currentStep === steps.length - 1;
  const showStepSummary = Boolean(stepSubmitAttempted[currentStep]) && currentStepInvalidCount > 0;

  return (
    <div className="min-h-screen bg-background">
      {/* Progress header */}
      <header className="border-b border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 sticky top-0 z-40">
        <div className="mx-auto max-w-4xl px-4 py-4 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between mb-6">
            <div>
              <h1 className="text-heading-lg font-bold text-text">Welcome to Engenox Atlas</h1>
              <p className="text-body-sm text-text-muted mt-1">
                Connect your Brand Card, tracked competitors, and first live probe in 4 steps
              </p>
            </div>
            <Badge variant="outline" size="sm">
              Step {currentStep + 1} of {steps.length}
            </Badge>
          </div>
          <StepIndicator currentStep={currentStep} />
        </div>
      </header>

      <main className="mx-auto max-w-4xl px-4 py-8 sm:px-6 lg:px-8">
        <div className="space-y-6">
          {currentStep === 0 && (
            <>
              <BrandStep
                data={data.brand}
                errors={brandErrors}
                touched={brandTouched}
                showAllErrors={Boolean(stepSubmitAttempted[0])}
                onChange={(d) => setData((prev) => ({ ...prev, brand: { ...prev.brand, ...d } }))}
                onBlurField={(field) => setBrandTouched((prev) => ({ ...prev, [field]: true }))}
              />
              <CompetitorsInputPanel
                competitors={data.competitors}
                onChange={(next) => setData((prev) => ({ ...prev, competitors: next }))}
              />
            </>
          )}
          {currentStep === 1 && (
            <QueriesStep
              data={data.queries}
              brandName={data.brand.name}
              validation={queriesValidation}
              touched={queriesTouched}
              showAllErrors={Boolean(stepSubmitAttempted[1])}
              onChange={(d) => setData((prev) => ({ ...prev, queries: d }))}
              onBlurIndex={(idx) => setQueriesTouched((prev) => ({ ...prev, [idx]: true }))}
            />
          )}
          {currentStep === 2 && (
            <ConsentStep
              data={data.consent}
              errors={consentErrors}
              touched={consentTouched}
              showAllErrors={Boolean(stepSubmitAttempted[2])}
              onChange={(d) =>
                setData((prev) => ({ ...prev, consent: { ...prev.consent, ...d } }))
              }
              onBlurField={(field) => setConsentTouched((prev) => ({ ...prev, [field]: true }))}
            />
          )}
          {currentStep === 3 && (
            <DialStep
              data={data.dial}
              brand={data.brand}
              primaryQuery={data.queries.find((q) => q.trim()) ?? ''}
              competitors={data.competitors.map((c) => c.name.trim()).filter(Boolean)}
              onChange={(d) => setData((prev) => ({ ...prev, dial: { ...prev.dial, ...d } }))}
            />
          )}
        </div>

        {showStepSummary && (
          <div
            className="mt-6 rounded-md border border-critical/30 bg-critical/10 px-4 py-3 text-body-xs text-critical flex items-center gap-2"
            role="alert"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              Fix {currentStepInvalidCount} highlighted field{currentStepInvalidCount === 1 ? '' : 's'} above before continuing.
            </span>
          </div>
        )}

        {/* Navigation */}
        <div className="mt-8 flex items-center justify-between pt-6 border-t border-border">
          <Button type="button" variant="ghost" size="sm" onClick={handleBack} disabled={isFirstStep}>
            <ArrowLeft className="h-4 w-4 mr-2" />
            Back
          </Button>
          <div className="flex items-center gap-3">
            {isLastStep ? (
              <Button
                type="button"
                variant="primary"
                size="lg"
                disabled={savingSetup}
                onClick={() => void handleNext()}
              >
                {savingSetup ? 'Saving Setup...' : 'Complete Setup'}
                <ArrowRight className="h-4 w-4 ml-2" />
              </Button>
            ) : (
              <Button
                type="button"
                variant="primary"
                size="lg"
                onClick={() => void handleNext()}
              >
                Continue
                <ArrowRight className="h-4 w-4 ml-2" />
              </Button>
            )}
          </div>
        </div>
      </main>

      <footer className="border-t border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60">
        <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6 lg:px-8">
          <p className="text-body-xs text-text-muted text-center">
            By continuing, you agree to our{' '}
            <a href="/terms" className="underline hover:text-brand">
              Terms of Service
            </a>{' '}
            and{' '}
            <a href="/privacy" className="underline hover:text-brand">
              Privacy Policy
            </a>
            . Engenox uses your brand data solely for AI perception measurement — never for training.
          </p>
        </div>
      </footer>
    </div>
  );
}

export default function OnboardingPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center">
          <div className="animate-pulse text-text-muted">Loading onboarding...</div>
        </div>
      }
    >
      <OnboardingContent />
    </Suspense>
  );
}
