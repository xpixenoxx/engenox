// web/src/app/page.tsx
// Landing page — public marketing surface with semantic HTML, structured data

import { Footer } from '@/components/Footer';
import type { Metadata } from 'next';
import Link from 'next/link';

export const metadata: Metadata = {
  title: 'Engenox — AI Brand Presence & Verified Fixes (Atlas)',
  description: 'See what AI says about your brand across ChatGPT, Perplexity, Gemini, Grok, and Claude, and ship verified GitHub PR fixes.',
  keywords: ['AI brand presence', 'AI search optimization', 'brand monitoring', 'LLM monitoring', 'schema.org JSON-LD'],
  authors: [{ name: 'Engenox' }],
  creator: 'Engenox',
  publisher: 'Engenox',
  robots: 'index, follow',
  openGraph: {
    title: 'Engenox — AI Brand Presence & Verified Fixes (Atlas)',
    description: 'See what AI says about your brand across major answer engines and ship verified fixes.',
    type: 'website',
    url: 'https://engenox.com',
    siteName: 'Engenox',
    images: [
      {
        url: '/og-default.png',
        width: 1200,
        height: 630,
        alt: 'Engenox — AI Brand Presence & Verified Fixes',
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Engenox — AI Brand Presence & Verified Fixes (Atlas)',
    description: 'See what AI says about your brand across major answer engines and ship verified fixes.',
    images: ['/og-default.png'],
    creator: '@engenox',
  },
  icons: {
    icon: '/favicon.ico',
    shortcut: '/favicon-16x16.png',
    apple: '/apple-touch-icon.png',
  },
  manifest: '/site.webmanifest',
};

const surfaces = [
  { name: 'ChatGPT', icon: '💬', color: 'text-surface-chatgpt', description: 'OpenAI conversational search & brand recall', checkLabel: 'Tracks entity mentions & product accuracy' },
  { name: 'Perplexity', icon: '🔍', color: 'text-surface-perplexity', description: 'Answer engine with live web citations', checkLabel: 'Audits cited domains & missing facts' },
  { name: 'Gemini', icon: '✨', color: 'text-surface-gemini', description: 'Google multimodal & Knowledge Graph answers', checkLabel: 'Verifies brand identity & schema alignment' },
  { name: 'Grok', icon: '⚡', color: 'text-surface-grok', description: 'xAI real-time conversational responses', checkLabel: 'Monitors positioning vs. tracked rivals' },
  { name: 'Claude', icon: '📘', color: 'text-surface-claude', description: 'Anthropic reasoning & category comparisons', checkLabel: 'Flags misrepresentations & omission gaps' },
];

const features = [
  {
    title: 'Perceive',
    description: 'Continuous probing across 5+ AI surfaces. See what AI systems actually say about your brand — with citations and confidence.',
    icon: '👁️',
  },
  {
    title: 'Diagnose',
    description: 'Entity-level truth: assertions, evidence, conflicts, and fallback states. Understand not just what\'s said, but why.',
    icon: '🔬',
  },
  {
    title: 'Propose',
    description: 'Interventions with diff previews, provenance chains, and candor scores. Every proposal shows its evidence and uncertainty.',
    icon: '💡',
  },
  {
    title: 'Measure',
    description: 'Causal Intervention-Outcome (CIO) corpus. Real uplift with confidence intervals, not vanity metrics.',
    icon: '📊',
  },
  {
    title: 'Autonomy Dial',
    description: 'Four-tier control: Off → Co-pilot → Auto-pilot with review (locked) → Full auto-pilot (locked). Three-axis ledger gates escalation.',
    icon: '🎛️',
  },
  {
    title: 'Candor Floor',
    description: 'No CI omitted. No contrarian block hidden. Provenance audit hover on every claim. Honesty is the product.',
    icon: '📜',
  },
];

const navItems = [
  { href: '#features', label: 'Features' },
  { href: '#pricing', label: 'Pricing' },
  { href: '/docs', label: 'Documentation' },
  { href: '#surfaces', label: 'Surfaces' },
  { href: '/login', label: 'Login', variant: 'ghost' },
  { href: '/onboarding', label: 'Get Started — $129/mo', variant: 'primary' },
];

export default function HomePage() {
  return (
    <>
      <header className="fixed top-0 left-0 right-0 z-50 bg-background/80 backdrop-blur-sm border-b border-border">
        <nav className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8" aria-label="Main navigation">
          <div className="flex h-16 items-center justify-between">
            <div className="flex items-center gap-8">
              <Link href="/" className="flex items-center gap-2 text-xl font-bold text-brand" aria-label="Engenox Home">
                <span className="text-2xl" aria-hidden="true">🧭</span>
                <span>Engenox</span>
              </Link>
              <div className="hidden md:flex items-center gap-6">
                {navItems.slice(0, 4).map((item) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    className="text-sm font-medium text-text-muted hover:text-text transition-colors"
                  >
                    {item.label}
                  </Link>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-3">
              <Link
                href="/login"
                className="hidden sm:block px-4 py-2 text-sm font-medium text-text-muted hover:text-text transition-colors"
              >
                Login
              </Link>
              <Link
                href="/onboarding"
                className="px-4 py-2 text-sm font-medium bg-brand text-white rounded-lg hover:bg-brand-hover transition-colors"
              >
                Get Started — $129/mo
              </Link>
            </div>
          </div>
        </nav>
      </header>

      <main>
        <section
          className="relative pt-32 pb-20 lg:pt-48 lg:pb-32 px-4 sm:px-6 lg:px-8"
          aria-labelledby="hero-heading"
        >
          <div className="mx-auto max-w-7xl">
            <div className="text-center space-y-8">
              <h1
                id="hero-heading"
                className="text-display-xl font-bold text-text tracking-tight prose-max"
              >
                See What AI Says About Your Brand. Fix It With Verified PRs.
              </h1>
              <p className="text-body-lg text-text-muted max-w-2xl mx-auto prose-max">
                Engenox Atlas perceives how AI systems represent your brand, diagnoses brand-truth
                conflicts with evidence, drafts reviewable GitHub PRs in Co-pilot mode, and measures
                causal mention-rate lift with conformal confidence intervals.
              </p>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-4">
                <Link
                  href="/onboarding"
                  className="w-full sm:w-auto px-8 py-3 text-base font-medium bg-brand text-white rounded-lg hover:bg-brand-hover transition-colors"
                >
                  Get Started — Starter $129/mo
                </Link>
                <Link
                  href="/docs"
                  className="w-full sm:w-auto px-8 py-3 text-base font-medium border border-border text-text rounded-lg hover:bg-surface-muted transition-colors"
                >
                  Read the Docs
                </Link>
              </div>
              <p className="text-body-sm text-text-muted">
                Starter plan $129/mo · Co-pilot PRs (you merge in GitHub) · Conformal CIs on every lift metric.
              </p>
            </div>
          </div>
        </section>

        <section
          id="surfaces"
          className="py-20 px-4 sm:px-6 lg:px-8 bg-surface-muted/50"
          aria-labelledby="surfaces-heading"
        >
          <div className="mx-auto max-w-7xl">
            <header className="text-center space-y-4 mb-16">
              <h2 id="surfaces-heading" className="text-heading-xl font-bold text-text">
                Five AI Surfaces. One Truth Layer.
              </h2>
              <p className="text-body-lg text-text-muted max-w-2xl mx-auto">
                We probe every major AI surface your buyers use. Each assertion carries citations,
                confidence, and integrity status.
              </p>
            </header>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-6">
              {surfaces.map((surface) => (
                <article
                  key={surface.name}
                  className="p-6 bg-surface-raised border border-border rounded-xl hover:border-brand/30 transition-colors"
                >
                  <div className="flex items-center gap-3 mb-4">
                    <span className="text-3xl" aria-hidden="true">{surface.icon}</span>
                    <h3 className="text-heading-sm font-semibold text-text">{surface.name}</h3>
                  </div>
                  <p className="text-body-sm text-text-muted">{surface.description}</p>
                  <span className={`inline-block mt-4 text-body-xs font-medium ${surface.color}`}>
                    {surface.checkLabel}
                  </span>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section
          id="features"
          className="py-20 px-4 sm:px-6 lg:px-8"
          aria-labelledby="features-heading"
        >
          <div className="mx-auto max-w-7xl">
            <header className="text-center space-y-4 mb-16">
              <h2 id="features-heading" className="text-heading-xl font-bold text-text">
                Built for Verifiable AI Presence
              </h2>
              <p className="text-body-lg text-text-muted max-w-2xl mx-auto">
                Not vanity scores. A closed loop with cross-family critique, deterministic safety gates, and conformal CIs.
              </p>
            </header>
            <dl className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
              {features.map((feature) => (
                <div
                  key={feature.title}
                  className="p-6 bg-surface-raised border border-border rounded-xl"
                >
                  <dt className="flex items-center gap-3 mb-4">
                    <span className="text-3xl" aria-hidden="true">{feature.icon}</span>
                    <span className="text-heading-sm font-semibold text-text">{feature.title}</span>
                  </dt>
                  <dd className="text-body-sm text-text-muted">{feature.description}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section
          id="architecture"
          className="py-20 px-4 sm:px-6 lg:px-8 bg-surface-muted/50"
          aria-labelledby="architecture-heading"
        >
          <div className="mx-auto max-w-7xl">
            <header className="text-center space-y-4 mb-16">
              <h2 id="architecture-heading" className="text-heading-xl font-bold text-text">
                Architecture That Compounds
              </h2>
              <p className="text-body-lg text-text-muted max-w-2xl mx-auto">
                Two spines. One proposing layer. Six consented, time-accumulated assets a clone cannot copy.
              </p>
            </header>
            <div className="space-y-12">
              <article className="grid lg:grid-cols-2 gap-8 items-center">
                <div>
                  <h3 className="text-heading-lg font-bold text-text mb-4">Bi-Temporal Knowledge Graph</h3>
                  <p className="text-body-base text-text-muted mb-4">
                    Postgres + AGE for operational graph. FalkorDB graduation for analytical workloads.
                    Valid-time + transaction-time on every assertion. RLS by tenant at the row level.
                  </p>
                  <ul className="space-y-2 text-body-sm text-text-muted">
                    <li>• Assertion view library (libs/kg) — only sanctioned query path</li>
                    <li>• Atlas migrations — expand/contract native, CI-integrated</li>
                    <li>• pgvector for working-set embeddings → Qdrant graduation</li>
                  </ul>
                </div>
                <div className="p-6 bg-surface-raised border border-border rounded-xl font-mono text-body-xs text-text-muted">
                  {"ASSERTION(entity_id, surface, query, claim, evidence[], confidence, valid_from, valid_to, txn_from, txn_to, integrity_hash)"}
                </div>
              </article>
              <article className="grid lg:grid-cols-2 gap-8 items-center">
                <div className="p-6 bg-surface-raised border border-border rounded-xl font-mono text-body-xs text-text-muted">
                  {"CIO_ROW(intervention_id, before_probe, after_probe, uplift_ci, n, segment, consent_timestamp, reviewer_ids[])"}
                </div>
                <div>
                  <h3 className="text-heading-lg font-bold text-text mb-4">Causal Intervention-Outcome Corpus</h3>
                  <p className="text-body-base text-text-muted mb-4">
                    Signed, integrity-tagged rows. Conformal prediction for CIs. Argilla human review +
                    consented panel ground truth. WORM mirror in R2 Object-Lock.
                  </p>
                  <ul className="space-y-2 text-body-sm text-text-muted">
                    <li>• Six consented assets: brand, queries, panel, corpus, dial, provenance</li>
                    <li>• Counterfactual uplift estimator — not correlation</li>
                    <li>• ClickHouse OLAP → nightly sync from Postgres</li>
                  </ul>
                </div>
              </article>
              <article className="grid lg:grid-cols-2 gap-8 items-center">
                <div>
                  <h3 className="text-heading-lg font-bold text-text mb-4">Bounded Proposing Layer</h3>
                  <p className="text-body-base text-text-muted mb-4">
                    Six stateless, schema-constrained seams. Cross-family Critic (GPT-5 + Gemini 3).
                    Never commits — only proposes. Dial default: Propose. Human merges.
                  </p>
                  <ul className="space-y-2 text-body-sm text-text-muted">
                    <li>• Extract → Draft → Embed → Adjudicate → Score&Plan → Abduce</li>
                    <li>• Constrained decoding (Outlines/XGrammar/GBNF)</li>
                    <li>• Deadlock → human escalation. No LLM tiebreaker.</li>
                  </ul>
                </div>
                <div className="p-6 bg-surface-raised border border-border rounded-xl font-mono text-body-xs text-text-muted">
                  {"SEAMS: Perceive | Diagnose | Propose | Review | Execute | Measure"}
                </div>
              </article>
            </div>
          </div>
        </section>

        <section
          id="candor"
          className="py-20 px-4 sm:px-6 lg:px-8"
          aria-labelledby="candor-heading"
        >
          <div className="mx-auto max-w-7xl text-center">
            <header className="space-y-4 mb-16">
              <h2 id="candor-heading" className="text-heading-xl font-bold text-text">
                Candor Is Not Optional
              </h2>
              <p className="text-body-lg text-text-muted max-w-2xl mx-auto">
                Every metric shows its CI. Every claim shows its evidence. Every proposal shows its
                contrarian block. The Provenance Audit Hover is on every assertion.
              </p>
            </header>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-8 max-w-4xl mx-auto">
              <article className="p-6 bg-surface-raised border border-border rounded-xl text-left">
                <h3 className="text-heading-sm font-semibold text-text mb-2">Confidence Intervals</h3>
                <p className="text-body-sm text-text-muted">
                  {'No lift number renders without its 95% CI. Small-N honesty microcopy when n < 30. Conformal prediction, not bootstrap.'}
                </p>
              </article>
              <article className="p-6 bg-surface-raised border border-border rounded-xl text-left">
                <h3 className="text-heading-sm font-semibold text-text mb-2">Contrarian Block</h3>
                <p className="text-body-sm text-text-muted">
                  The strongest counter-evidence rendered alongside every proposal. Honesty expandable
                  shows the full ledger.
                </p>
              </article>
              <article className="p-6 bg-surface-raised border border-border rounded-xl text-left">
                <h3 className="text-heading-sm font-semibold text-text mb-2">Provenance Audit Hover</h3>
                <p className="text-body-sm text-text-muted">
                  One hover: source ID, claim, confidence, evidence count, integrity status, timestamp.
                  No hidden provenance.
                </p>
              </article>
            </div>
          </div>
        </section>

        <section
          id="pricing"
          className="py-20 px-4 sm:px-6 lg:px-8 bg-surface-muted/50"
          aria-labelledby="pricing-heading"
        >
          <div className="mx-auto max-w-3xl text-center">
            <header className="space-y-3 mb-10">
              <h2 id="pricing-heading" className="text-heading-xl font-bold text-text">
                Simple MVP Pricing
              </h2>
              <p className="text-body-lg text-text-muted">
                Every workspace runs the full closed loop with strict Candor guarantees.
              </p>
            </header>
            <div className="p-8 bg-surface-raised border border-border rounded-xl text-left space-y-6">
              <div className="flex flex-wrap items-baseline justify-between gap-4 border-b border-border pb-6">
                <div>
                  <h3 className="text-heading-lg font-bold text-text">Starter</h3>
                  <p className="text-body-sm text-text-muted mt-1">
                    Full Atlas loop for 1 brand · optional concierge setup available
                  </p>
                </div>
                <div className="text-right">
                  <span className="text-display-sm font-bold text-text">$129</span>
                  <span className="text-body-sm text-text-muted">/month</span>
                </div>
              </div>
              <ul className="grid sm:grid-cols-2 gap-3 text-body-sm text-text-muted">
                <li>• 5 AI surfaces monitored continuously</li>
                <li>• 50 canonical buyer queries + 3 tracked competitors</li>
                <li>• Co-pilot GitHub PRs (human-reviewed &amp; merged)</li>
                <li>• Candor Report with 90% conformal CIs &amp; contrarian caveats</li>
                <li>• Zero-LLM deterministic Action gates + Ed25519 manifest</li>
                <li>• Bi-temporal Knowledge Graph brand truth spine</li>
              </ul>
              <div className="pt-2 flex flex-col sm:flex-row items-center gap-4">
                <Link
                  href="/onboarding"
                  className="w-full sm:w-auto px-8 py-3 text-center text-base font-medium bg-brand text-white rounded-lg hover:bg-brand-hover transition-colors"
                >
                  Get Started — $129/mo
                </Link>
                <Link
                  href="/dashboard"
                  className="w-full sm:w-auto px-8 py-3 text-center text-base font-medium border border-border text-text rounded-lg hover:bg-surface-muted transition-colors"
                >
                  Open Live Dashboard
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <Footer />
    </>
  );
}

