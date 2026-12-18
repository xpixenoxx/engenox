// web/src/app/docs/page.tsx
// Engenox Atlas Documentation overview — eliminates /docs 404 from Footer and Dashboard sidebar

import { Footer } from '@/components/Footer';
import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Documentation — Engenox Atlas',
  description: 'How Engenox Atlas monitors AI brand citations, resolves brand-truth conflicts, proposes GitHub PRs, and measures causal lift.',
};

const LOOP_PHASES = [
  {
    step: '1. Perception (Live AI Probes + Extract)',
    detail:
      'Queries ChatGPT, Perplexity, Gemini, Grok, and Claude (requiring consent on the Consent Ledger), parses raw answers into assertions via constrained extraction, and records citation rates per surface.',
    link: '/perception',
    linkLabel: 'Open Perception Workbench',
  },
  {
    step: '2. Decision (Adjudicate → Draft → Critique)',
    detail:
      'Compares extracted assertions against your Knowledge Graph Brand Card, classifies MISSING vs MISREPRESENTED conflicts, drafts schema.org JSON-LD or /llms.txt patches, and enforces an independent cross-family Critic check.',
    link: '/conflicts',
    linkLabel: 'Inspect Conflicts',
  },
  {
    step: '3. Action (Zero-LLM Safety Gates → Human-Merged PR)',
    detail:
      'Zero LLMs execute in Action. Deterministic allow-list globs, DiffReviewer checks, the two-pass Cedar dial gate (Co-pilot default), and Ed25519 manifest signing open a GitHub PR for your team to review and merge.',
    link: '/interventions',
    linkLabel: 'Review Interventions',
  },
  {
    step: '4. Measurement (SCM + DML + Conformal CI)',
    detail:
      'Computes pre/post lift using Synthetic Control and Double Machine Learning, quarantines exogenous shocks via EWMA/CUSUM guards, and commits signed outcomes with mandatory confidence intervals and contrarian caveats.',
    link: '/report',
    linkLabel: 'View Candor Report',
  },
];

export default function DocsPage() {
  return (
    <>
      <header className="border-b border-border bg-background/90 backdrop-blur-sm sticky top-0 z-30">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-2 text-xl font-bold text-brand">
            <span aria-hidden="true">🧭</span>
            <span>Engenox</span>
          </Link>
          <div className="flex items-center gap-3">
            <Link href="/dashboard" className="text-body-sm font-medium text-text-muted hover:text-text">
              Dashboard
            </Link>
            <Link
              href="/onboarding"
              className="px-4 py-2 text-body-sm font-medium bg-brand text-white rounded-lg hover:bg-brand-hover transition-colors"
            >
              Get Started — $129/mo
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-14 sm:px-6 lg:px-8 space-y-12">
        <section className="space-y-4">
          <h1 className="text-heading-2xl font-bold text-text">Engenox Atlas Documentation</h1>
          <p className="text-body-lg text-text-muted max-w-3xl">
            Engenox is an AI presence monitoring and verified fix system (Atlas). It shows what major AI answer engines say about your brand, detects gaps against your canonical Brand Card, and opens reviewable GitHub Pull Requests—never auto-merging in Starter MVP.
          </p>
        </section>

        <section className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {LOOP_PHASES.map((phase) => (
            <article key={phase.step} className="p-6 rounded-xl border border-border bg-surface-raised space-y-3">
              <h2 className="text-heading-sm font-semibold text-text">{phase.step}</h2>
              <p className="text-body-sm text-text-muted leading-relaxed">{phase.detail}</p>
              <Link href={phase.link} className="inline-block text-body-sm font-medium text-brand hover:underline">
                {phase.linkLabel} →
              </Link>
            </article>
          ))}
        </section>

        <section className="p-6 rounded-xl border border-border bg-surface-muted/40 space-y-4">
          <h2 className="text-heading-md font-bold text-text">Candor Floor &amp; Autonomy Dial Invariants</h2>
          <ul className="list-disc pl-6 space-y-2 text-body-sm text-text-muted">
            <li><strong>No vanity visibility scores:</strong> Every AI metric reports exact mention rate or lift alongside its conformal confidence interval and small-N candor notice.</li>
            <li><strong>Autonomy Dial (MVP):</strong> Supports <code className="font-mono text-text">Off</code> (observe only) and <code className="font-mono text-text">Co-pilot</code> (draft PRs; human merges in GitHub). <code className="font-mono text-text">Auto-pilot with review</code> and <code className="font-mono text-text">Full auto-pilot</code> remain locked until 3/3 empirical calibration axes pass.</li>
            <li><strong>Live AI vs Crawl Separation:</strong> Technical website crawlability (robots.txt, JSON-LD, /llms.txt) never inflates live AI citation denominators.</li>
          </ul>
          <div className="pt-2 flex flex-wrap gap-4 text-body-sm">
            <Link href="/brand-card" className="text-brand hover:underline">Configure Brand Card</Link>
            <Link href="/consent" className="text-brand hover:underline">Manage Surface Consent</Link>
            <Link href="/settings" className="text-brand hover:underline">Connect GitHub Target</Link>
            <Link href="/security" className="text-brand hover:underline">Security Architecture</Link>
          </div>
        </section>
      </main>

      <Footer />
    </>
  );
}
