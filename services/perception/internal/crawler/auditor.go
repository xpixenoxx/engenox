// internal/crawler/auditor.go — Deterministic, proportional AI-readiness scorer and ConflictType finding generator.

package crawler

import (
	"fmt"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

const (
	maxDetailedFindingsPerCode = 10
	slowPageThresholdMs        = 3500
)

type findingOverflow struct {
	template AuditFinding
	extra    int
	total    int
}

// Audit inspects robots.txt, llms.txt, sitemaps, and crawled pages to produce
// weighted AI-readiness scores (0-100) and prioritized findings across crawls from 1 to 25,000+ pages.
func Audit(targetURL string, robots RobotsReport, llms LlmsTxtReport, sitemap SitemapReport, pages []PageResult) (ScoreBreakdown, []AuditFinding) {
	return auditInternal(targetURL, robots, llms, sitemap, nil, pages, true)
}

// AuditWithSitemap runs Audit while cross-checking crawled page directives against XML sitemap URL membership.
func AuditWithSitemap(
	targetURL string,
	robots RobotsReport,
	llms LlmsTxtReport,
	sitemap SitemapReport,
	sitemapURLSet map[string]bool,
	pages []PageResult,
) (ScoreBreakdown, []AuditFinding) {
	return auditInternal(targetURL, robots, llms, sitemap, sitemapURLSet, pages, true)
}

// ComputeLiveScore computes the exact real-time ScoreBreakdown (including live ScoreMetrics)
// using the identical scoring rules as AuditWithSitemap while skipping finding list allocations.
func ComputeLiveScore(
	targetURL string,
	robots RobotsReport,
	llms LlmsTxtReport,
	sitemap SitemapReport,
	sitemapURLSet map[string]bool,
	pages []PageResult,
) ScoreBreakdown {
	score, _ := auditInternal(targetURL, robots, llms, sitemap, sitemapURLSet, pages, false)
	return score
}

func auditInternal(
	targetURL string,
	robots RobotsReport,
	llms LlmsTxtReport,
	sitemap SitemapReport,
	sitemapURLSet map[string]bool,
	pages []PageResult,
	collectFindings bool,
) (ScoreBreakdown, []AuditFinding) {
	var (
		findings       []AuditFinding
		seenKey        map[string]bool
		perCodeCount   map[string]int
		overflowByCode map[string]*findingOverflow
		overflowOrder  []string
	)
	if collectFindings {
		findings = make([]AuditFinding, 0, 16)
		seenKey = make(map[string]bool)
		perCodeCount = make(map[string]int)
		overflowByCode = make(map[string]*findingOverflow)
	}

	addFinding := func(f AuditFinding) {
		if !collectFindings {
			return
		}
		key := f.Code + "|" + f.URL
		if seenKey[key] {
			return
		}
		seenKey[key] = true
		findings = append(findings, f)
	}

	addPageFinding := func(f AuditFinding) {
		if !collectFindings {
			return
		}
		key := f.Code + "|" + f.URL
		if seenKey[key] {
			return
		}
		seenKey[key] = true
		perCodeCount[f.Code]++
		if perCodeCount[f.Code] <= maxDetailedFindingsPerCode {
			findings = append(findings, f)
			return
		}
		ov, exists := overflowByCode[f.Code]
		if !exists {
			ov = &findingOverflow{template: f}
			overflowByCode[f.Code] = ov
			overflowOrder = append(overflowOrder, f.Code)
		}
		ov.extra++
		ov.total = perCodeCount[f.Code]
	}

	crawlScore := 100
	structuredScore := 100
	metadataScore := 100
	techScore := 100

	// 1. Evaluate AI crawler access in robots.txt (RFC 9309)
	highPriorityBots := map[string]bool{
		"GPTBot":          true,
		"OAI-SearchBot":   true,
		"PerplexityBot":   true,
		"ClaudeBot":       true,
		"Google-Extended": true,
	}
	allowedBots := 0
	totalBots := len(robots.BotAccess)
	blockedPriorityBots := make([]string, 0)
	blockedSecondaryBots := make([]string, 0)
	for _, b := range robots.BotAccess {
		if b.Allowed {
			allowedBots++
			continue
		}
		if highPriorityBots[b.Bot] {
			blockedPriorityBots = append(blockedPriorityBots, b.Bot)
		} else {
			blockedSecondaryBots = append(blockedSecondaryBots, b.Bot)
		}
	}
	allBlockedBots := append(append([]string(nil), blockedPriorityBots...), blockedSecondaryBots...)
	if len(allBlockedBots) > 0 {
		penalty := len(blockedPriorityBots)*15 + len(blockedSecondaryBots)*5
		sev := "medium"
		if len(blockedPriorityBots) >= 3 {
			sev = "critical"
		} else if len(blockedPriorityBots) >= 1 {
			sev = "high"
		}
		crawlScore = clampScore(crawlScore - penalty)
		addFinding(AuditFinding{
			Code:           "AI_BOT_BLOCKED",
			Severity:       sev,
			Category:       "crawlability",
			ConflictType:   "MISSING",
			URL:            robots.URL,
			Title:          fmt.Sprintf("%d AI crawler(s) blocked in robots.txt", len(allBlockedBots)),
			Detail:         fmt.Sprintf("Blocked crawlers: %s.", strings.Join(allBlockedBots, ", ")),
			Recommendation: "Allow OAI-SearchBot, GPTBot, PerplexityBot, ClaudeBot, and Google-Extended on public brand/product routes in robots.txt.",
		})
	}

	if !robots.Found {
		if robots.StatusCode == http.StatusTooManyRequests {
			crawlScore = clampScore(crawlScore - 5)
			addFinding(AuditFinding{
				Code:           "ROBOTS_RATE_LIMITED",
				Severity:       "medium",
				Category:       "crawlability",
				ConflictType:   "AMBIGUOUS",
				URL:            robots.URL,
				Title:          "robots.txt rate-limited by origin (HTTP 429)",
				Detail:         "Origin WAF/CDN returned HTTP 429 when fetching /robots.txt, so AI crawler directives could not be verified.",
				Recommendation: "Ensure /robots.txt is cached at the CDN edge without WAF rate-limiting so AI crawlers can always read crawl rules.",
			})
		} else {
			crawlScore = clampScore(crawlScore - 10)
			addFinding(AuditFinding{
				Code:           "MISSING_ROBOTS_TXT",
				Severity:       "low",
				Category:       "crawlability",
				ConflictType:   "MISSING",
				URL:            robots.URL,
				Title:          "robots.txt not found",
				Detail:         "No valid plain-text robots.txt file returned HTTP 200.",
				Recommendation: "Publish /robots.txt explicitly allowing AI answer-engine crawlers and linking your sitemap.xml.",
			})
		}
	}

	// 2. Sitemap & llms.txt checks
	if !sitemap.Found {
		crawlScore = clampScore(crawlScore - 10)
		addFinding(AuditFinding{
			Code:           "MISSING_SITEMAP",
			Severity:       "medium",
			Category:       "crawlability",
			ConflictType:   "MISSING",
			URL:            targetURL,
			Title:          "XML sitemap not found",
			Detail:         "Neither robots.txt Sitemap directives nor /sitemap.xml returned a valid XML sitemap.",
			Recommendation: "Publish /sitemap.xml and declare it via Sitemap: in /robots.txt.",
		})
	}

	if !llms.Found {
		crawlScore = clampScore(crawlScore - 5)
		if llms.StatusCode == http.StatusTooManyRequests {
			addFinding(AuditFinding{
				Code:           "LLMS_RATE_LIMITED",
				Severity:       "low",
				Category:       "crawlability",
				ConflictType:   "AMBIGUOUS",
				URL:            llms.URL,
				Title:          "/llms.txt rate-limited by origin (HTTP 429)",
				Detail:         "Origin WAF/CDN returned HTTP 429 when checking /llms.txt, so presence could not be verified.",
				Recommendation: "Exempt static plain-text /llms.txt from aggressive WAF per-IP burst throttling.",
			})
		} else {
			detail := "No /llms.txt index file detected."
			if llms.Soft404 {
				if llms.Reason != "" {
					detail = fmt.Sprintf("/llms.txt failed llmstxt.org validation (%s).", llms.Reason)
				} else {
					detail = "/llms.txt returned a soft-404 response instead of plain-text Markdown."
				}
			}
			addFinding(AuditFinding{
				Code:           "MISSING_LLMS_TXT",
				Severity:       "low",
				Category:       "crawlability",
				ConflictType:   "MISSING",
				URL:            llms.URL,
				Title:          "Missing or invalid /llms.txt",
				Detail:         detail,
				Recommendation: "Publish a plain-text Markdown /llms.txt with an # H1 brand title, > summary blockquote, and canonical resource links.",
			})
		}
	}

	// Check HTTPS on public domains (exempt loopback test servers)
	if parsedTarget, err := url.Parse(targetURL); err == nil && strings.EqualFold(parsedTarget.Scheme, "http") {
		host := strings.ToLower(parsedTarget.Hostname())
		if host != "127.0.0.1" && host != "localhost" && host != "::1" {
			techScore = clampScore(techScore - 15)
			addFinding(AuditFinding{
				Code:           "INSECURE_HTTP",
				Severity:       "medium",
				Category:       "technical_health",
				ConflictType:   "WRONG",
				URL:            targetURL,
				Title:          "Target URL served over plain HTTP instead of HTTPS",
				Detail:         "AI answer engines deprioritize unencrypted HTTP citations.",
				Recommendation: "Enforce HTTPS with a 301 permanent redirect to your canonical https:// origin.",
			})
		}
	}

	// 3. Page-level inspections
	hasOrgOrWebsiteSchema := false
	hasEntityDescription := false
	hasSameAs := false
	successfulHTMLPages := 0
	indexableHTMLPages := 0
	indexablePagesWithJSONLD := 0
	allPagesWithJSONLD := 0
	thinPages := 0
	slowPages := 0
	var totalLatencyMs int64

	pagesWithTitle := 0
	pagesWithDesc := 0
	pagesWithCanonical := 0
	pagesWithH1 := 0
	pagesWithOG := 0

	missingTitlePages := 0
	missingDescPages := 0
	missingCanonicalPages := 0
	missingH1Pages := 0
	missingOGPages := 0

	redirectChainPages := 0
	brokenPages := 0
	rateLimitedPages := 0
	var rateLimitedExamples []string

	totalNoIndexPages := 0
	rootNoIndex := false
	explicitNoAIPages := 0
	sitemapNoIndexPages := 0
	utilityNoIndexPages := 0
	hasSitemapMembership := len(sitemapURLSet) > 0

	jsonLDErrPages := 0
	titleCounts := make(map[string]int)

	for _, p := range pages {
		// Distinguish origin HTTP 429 rate-limiting from genuinely broken pages
		if p.StatusCode == http.StatusTooManyRequests || (p.RateLimited && p.StatusCode == 0 && p.Error != "") {
			rateLimitedPages++
			if len(rateLimitedExamples) < 3 {
				rateLimitedExamples = append(rateLimitedExamples, p.URL)
			}
			continue
		}

		if p.Error != "" || p.StatusCode >= 400 || p.StatusCode == 0 {
			brokenPages++
			addPageFinding(AuditFinding{
				Code:           "BROKEN_PAGE",
				Severity:       "high",
				Category:       "technical_health",
				ConflictType:   "WRONG",
				URL:            p.URL,
				Title:          fmt.Sprintf("Page failed to load cleanly (HTTP %d)", p.StatusCode),
				Detail:         nonEmpty(p.Error, fmt.Sprintf("Returned HTTP status %d", p.StatusCode)),
				Recommendation: "Fix broken internal/sitemap links or ensure the target URL returns HTTP 200 OK.",
			})
			continue
		}

		if p.RedirectCount >= 3 {
			redirectChainPages++
			addPageFinding(AuditFinding{
				Code:           "REDIRECT_CHAIN",
				Severity:       "low",
				Category:       "technical_health",
				ConflictType:   "AMBIGUOUS",
				URL:            p.URL,
				Title:          fmt.Sprintf("Multi-hop redirect chain (%d redirects)", p.RedirectCount),
				Detail:         fmt.Sprintf("Redirected %d times before reaching %s.", p.RedirectCount, p.FinalURL),
				Recommendation: "Link directly to the final canonical destination URL to avoid crawler hop attrition.",
			})
		}

		if p.NoIndex {
			totalNoIndexPages++
			explicitNoAI := hasExplicitNoAIDirective(p.MetaRobots) || hasExplicitNoAIDirective(p.XRobotsTag)
			inSitemap := hasSitemapMembership && (sitemapURLSet[p.FinalURL] || sitemapURLSet[p.URL])

			switch {
			case p.Depth == 0:
				rootNoIndex = true
				addPageFinding(AuditFinding{
					Code:           "NOINDEX_DIRECTIVE",
					Severity:       "critical",
					Category:       "crawlability",
					ConflictType:   "MISSING",
					URL:            p.FinalURL,
					Title:          "Target entry page blocks indexing via noindex/noai directive",
					Detail:         fmt.Sprintf("meta robots=%q X-Robots-Tag=%q", p.MetaRobots, p.XRobotsTag),
					Recommendation: "Remove noindex/noai directives from your primary landing page so AI search engines can index and cite it.",
				})
			case explicitNoAI:
				explicitNoAIPages++
				addPageFinding(AuditFinding{
					Code:           "AI_META_BLOCKED",
					Severity:       "high",
					Category:       "crawlability",
					ConflictType:   "MISSING",
					URL:            p.FinalURL,
					Title:          "Page explicitly blocks AI citation via noai/noimageai directive",
					Detail:         fmt.Sprintf("meta robots=%q X-Robots-Tag=%q", p.MetaRobots, p.XRobotsTag),
					Recommendation: "Remove noai directives from public product and documentation pages meant to be cited by AI engines.",
				})
			case inSitemap:
				sitemapNoIndexPages++
				addPageFinding(AuditFinding{
					Code:           "SITEMAP_NOINDEX_CONFLICT",
					Severity:       "high",
					Category:       "crawlability",
					ConflictType:   "AMBIGUOUS",
					URL:            p.FinalURL,
					Title:          "URL listed in XML sitemap is marked noindex",
					Detail:         fmt.Sprintf("Sitemap includes %s, but page emits meta robots=%q X-Robots-Tag=%q.", p.FinalURL, p.MetaRobots, p.XRobotsTag),
					Recommendation: "Either remove noindex if the page should be cited, or remove the URL from sitemap.xml.",
				})
			default:
				utilityNoIndexPages++
				if !hasSitemapMembership {
					addPageFinding(AuditFinding{
						Code:           "NOINDEX_DIRECTIVE",
						Severity:       "medium",
						Category:       "crawlability",
						ConflictType:   "MISSING",
						URL:            p.FinalURL,
						Title:          "Page blocks indexing via noindex directive",
						Detail:         fmt.Sprintf("meta robots=%q X-Robots-Tag=%q", p.MetaRobots, p.XRobotsTag),
						Recommendation: "Verify only utility/private pages carry noindex, and publish an XML sitemap listing canonical indexable routes.",
					})
				}
			}
		}

		if isHTMLContentType(p.ContentType) {
			successfulHTMLPages++
			totalLatencyMs += p.LatencyMs
			hasPageJSONLD := len(p.JSONLDTypes) > 0 || len(p.JSONLDEntities) > 0
			if hasPageJSONLD {
				allPagesWithJSONLD++
			}

			// Evaluate content richness, metadata, canonicals, and schema coverage strictly on indexable HTML pages
			// so utility routes intentionally marked `noindex` (e.g. /login, /search, /404) do not distort site quality scores.
			if !p.NoIndex {
				indexableHTMLPages++
				if hasPageJSONLD {
					indexablePagesWithJSONLD++
				}
				if p.LatencyMs > slowPageThresholdMs {
					slowPages++
					addPageFinding(AuditFinding{
						Code:           "SLOW_PAGE_RESPONSE",
						Severity:       "low",
						Category:       "technical_health",
						ConflictType:   "AMBIGUOUS",
						URL:            p.FinalURL,
						Title:          fmt.Sprintf("Slow HTML server response (%dms)", p.LatencyMs),
						Detail:         "AI retrieval bots (OAI-SearchBot, PerplexityBot) enforce tight 2–5s fetch deadlines.",
						Recommendation: "Cache server-rendered HTML at the CDN edge to keep TTFB and HTML delivery under 1000ms.",
					})
				}
				if p.WordCount < 50 {
					thinPages++
					addPageFinding(AuditFinding{
						Code:           "THIN_OR_CSR_HTML",
						Severity:       "high",
						Category:       "technical_health",
						ConflictType:   "MISSING",
						URL:            p.FinalURL,
						Title:          fmt.Sprintf("Very thin initial HTML (%d visible words)", p.WordCount),
						Detail:         "Page may rely on client-side JS rendering; LLM bots fetching raw HTML see little or no copy.",
						Recommendation: "Ensure core product claims, pricing, and entity descriptions are server-rendered in initial HTML.",
					})
				}
				if p.Title == "" {
					missingTitlePages++
					addPageFinding(AuditFinding{
						Code:           "MISSING_TITLE",
						Severity:       "medium",
						Category:       "metadata",
						ConflictType:   "MISSING",
						URL:            p.FinalURL,
						Title:          "Missing <title> tag",
						Detail:         "Page lacks a non-empty <title> element.",
						Recommendation: "Add a clear, canonical <title> identifying your brand and page topic.",
					})
				} else {
					pagesWithTitle++
					titleCounts[strings.ToLower(strings.TrimSpace(p.Title))]++
				}
				if p.MetaDescription == "" {
					missingDescPages++
					addPageFinding(AuditFinding{
						Code:           "MISSING_META_DESCRIPTION",
						Severity:       "medium",
						Category:       "metadata",
						ConflictType:   "MISSING",
						URL:            p.FinalURL,
						Title:          "Missing meta description",
						Detail:         "Page lacks <meta name=\"description\">.",
						Recommendation: "Add a factual 140-160 character meta description summarizing verified claims.",
					})
				} else {
					pagesWithDesc++
				}
				if p.CanonicalStatus == "missing" {
					missingCanonicalPages++
					addPageFinding(AuditFinding{
						Code:           "MISSING_CANONICAL",
						Severity:       "medium",
						Category:       "metadata",
						ConflictType:   "AMBIGUOUS",
						URL:            p.FinalURL,
						Title:          "Missing <link rel=\"canonical\">",
						Detail:         "No canonical URL declared, increasing duplicate-URL attribution ambiguity.",
						Recommendation: "Emit a self-referencing <link rel=\"canonical\"> tag on every indexable page.",
					})
				} else {
					pagesWithCanonical++
				}
				if len(p.H1s) == 0 {
					missingH1Pages++
					addPageFinding(AuditFinding{
						Code:           "MISSING_H1",
						Severity:       "low",
						Category:       "metadata",
						ConflictType:   "MISSING",
						URL:            p.FinalURL,
						Title:          "Missing <h1> heading",
						Detail:         "Page has no visible <h1> heading in server-rendered HTML.",
						Recommendation: "Include a clear primary <h1> heading summarizing the page entity or topic.",
					})
				} else {
					pagesWithH1++
				}
				if len(p.OpenGraph) == 0 {
					missingOGPages++
				} else {
					pagesWithOG++
				}
			}
		}

		if len(p.JSONLDErrors) > 0 {
			jsonLDErrPages++
			addPageFinding(AuditFinding{
				Code:           "INVALID_JSONLD",
				Severity:       "high",
				Category:       "structured_data",
				ConflictType:   "WRONG",
				URL:            p.FinalURL,
				Title:          "Invalid JSON-LD syntax detected",
				Detail:         strings.Join(p.JSONLDErrors, "; "),
				Recommendation: "Fix malformed JSON inside <script type=\"application/ld+json\"> so parsers can extract entity claims.",
			})
		}

		for _, ent := range p.JSONLDEntities {
			for _, t := range ent.Types {
				if isPrimaryBrandOrSiteSchema(t) {
					hasOrgOrWebsiteSchema = true
					if strings.TrimSpace(ent.Description) != "" {
						hasEntityDescription = true
					}
				}
				if isEntityAuthoritySchema(t) && len(ent.SameAs) > 0 {
					hasSameAs = true
				}
			}
		}
	}

	// Emit roll-up summary findings for any issue affecting >10 pages so 500–25,000 page crawls stay fast & readable
	if collectFindings {
		for _, code := range overflowOrder {
			ov := overflowByCode[code]
			findings = append(findings, AuditFinding{
				Code:           code,
				Severity:       ov.template.Severity,
				Category:       ov.template.Category,
				ConflictType:   ov.template.ConflictType,
				URL:            fmt.Sprintf("%s (+%d pages)", targetURL, ov.extra),
				Title:          fmt.Sprintf("+%d additional page(s) triggered %s (%d of %d crawled pages total)", ov.extra, code, ov.total, len(pages)),
				Detail:         "First 10 affected URLs are listed individually; filter the Crawled Pages table below to inspect every affected URL.",
				Recommendation: ov.template.Recommendation,
			})
		}
	}

	if rateLimitedPages > 0 {
		penalty := max(2, proportionalPenalty(rateLimitedPages, len(pages), 20))
		crawlScore = clampScore(crawlScore - penalty)
		addFinding(AuditFinding{
			Code:           "ORIGIN_RATE_LIMITED",
			Severity:       "medium",
			Category:       "crawlability",
			ConflictType:   "AMBIGUOUS",
			URL:            rateLimitedExamples[0],
			Title:          fmt.Sprintf("%d page(s) rate-limited by origin CDN/WAF (HTTP 429)", rateLimitedPages),
			Detail:         fmt.Sprintf("Origin throttled automated requests even after polite backoff (e.g., %s). These URLs are not broken links, so Technical Health was not penalized as broken.", strings.Join(rateLimitedExamples, ", ")),
			Recommendation: "Verify WAF/CDN bot rules allow verified AI search crawlers (OAI-SearchBot, PerplexityBot, ClaudeBot, Google-Extended) without aggressive per-IP burst throttling.",
		})
	}

	// Apply noindex crawlability deductions with sitemap awareness
	if rootNoIndex {
		crawlScore = clampScore(crawlScore - 45)
	}
	htmlDenom := max(1, successfulHTMLPages)
	if explicitNoAIPages > 0 {
		crawlScore = clampScore(crawlScore - proportionalPenalty(explicitNoAIPages, htmlDenom, 35))
	}
	if sitemapNoIndexPages > 0 {
		crawlScore = clampScore(crawlScore - max(4, proportionalPenalty(sitemapNoIndexPages, htmlDenom, 35)))
	}
	if utilityNoIndexPages > 0 {
		if !hasSitemapMembership {
			crawlScore = clampScore(crawlScore - proportionalPenalty(utilityNoIndexPages, htmlDenom, 50))
		} else {
			// When a site properly omits utility noindex pages (/login, /privacy, /search) from sitemap.xml,
			// only penalize if >20% of internal links lead to noindex pages.
			allowance := successfulHTMLPages / 5
			if utilityNoIndexPages > allowance {
				excess := utilityNoIndexPages - allowance
				crawlScore = clampScore(crawlScore - proportionalPenalty(excess, htmlDenom, 35))
				addFinding(AuditFinding{
					Code:           "HIGH_NOINDEX_SHARE",
					Severity:       "medium",
					Category:       "crawlability",
					ConflictType:   "MISSING",
					URL:            targetURL,
					Title:          fmt.Sprintf("%d crawled internal URLs carry noindex (%d%% of HTML pages)", utilityNoIndexPages, (utilityNoIndexPages*100)/htmlDenom),
					Detail:         "A large share of internally linked pages opt out of indexing.",
					Recommendation: "Ensure core product, category, and documentation routes are indexable and avoid linking heavily to utility noindex pages.",
				})
			}
		}
	}

	evalPages := indexableHTMLPages
	if evalPages == 0 && successfulHTMLPages > 0 {
		// All crawled HTML pages carried noindex (e.g. staging site); fall back to successfulHTMLPages for schema/meta ratios
		evalPages = successfulHTMLPages
	}

	if successfulHTMLPages > 0 {
		if !hasOrgOrWebsiteSchema {
			structuredScore = clampScore(structuredScore - 50)
			addFinding(AuditFinding{
				Code:           "MISSING_ORG_JSONLD",
				Severity:       "high",
				Category:       "structured_data",
				ConflictType:   "MISSING",
				URL:            targetURL,
				Title:          "No Organization, Product, or WebSite JSON-LD schema detected",
				Detail:         "None of the crawled pages expose machine-readable Schema.org entity markup.",
				Recommendation: "Embed Organization JSON-LD with legalName, url, description, logo, foundingDate, and sameAs links.",
			})
		} else {
			if !hasSameAs {
				structuredScore = clampScore(structuredScore - 15)
				addFinding(AuditFinding{
					Code:           "MISSING_SAME_AS",
					Severity:       "medium",
					Category:       "structured_data",
					ConflictType:   "AMBIGUOUS",
					URL:            targetURL,
					Title:          "Organization schema lacks sameAs provenance links",
					Detail:         "Adding sameAs URLs (GitHub, LinkedIn, Crunchbase, Wikipedia) disambiguates your entity across LLMs.",
					Recommendation: "Populate sameAs array in your Organization JSON-LD block.",
				})
			}
			if !hasEntityDescription {
				structuredScore = clampScore(structuredScore - 8)
				addFinding(AuditFinding{
					Code:           "INCOMPLETE_ENTITY_JSONLD",
					Severity:       "low",
					Category:       "structured_data",
					ConflictType:   "MISSING",
					URL:            targetURL,
					Title:          "Primary Schema.org entity lacks a description property",
					Detail:         "Entity JSON-LD is present but omits a machine-readable description summarizing core offerings.",
					Recommendation: "Add a concise, factual description field to your Organization or Product JSON-LD block.",
				})
			}
			if indexableHTMLPages >= 2 {
				missingSchemaPages := indexableHTMLPages - indexablePagesWithJSONLD
				if missingSchemaPages > 0 {
					covPenalty := proportionalPenalty(missingSchemaPages, indexableHTMLPages, 15)
					structuredScore = clampScore(structuredScore - covPenalty)
					if indexablePagesWithJSONLD*2 < indexableHTMLPages {
						addFinding(AuditFinding{
							Code:           "LOW_PAGE_JSONLD_COVERAGE",
							Severity:       "low",
							Category:       "structured_data",
							ConflictType:   "MISSING",
							URL:            targetURL,
							Title:          fmt.Sprintf("Low multi-page JSON-LD coverage (%d of %d indexable pages)", indexablePagesWithJSONLD, indexableHTMLPages),
							Detail:         "Most secondary pages lack page-specific Schema.org markup (Product, FAQPage, Article, BreadcrumbList).",
							Recommendation: "Emit page-level JSON-LD across key product, service, and FAQ routes.",
						})
					}
				}
			}
		}
	}

	if jsonLDErrPages > 0 {
		structuredScore = clampScore(structuredScore - max(4, proportionalPenalty(jsonLDErrPages, htmlDenom, 45)))
	}

	duplicateTitlePages := 0
	if successfulHTMLPages > 0 {
		if indexableHTMLPages > 0 {
			for _, cnt := range titleCounts {
				if cnt >= 3 {
					duplicateTitlePages += cnt - 1
				}
			}
			if duplicateTitlePages > 0 && duplicateTitlePages*10 >= indexableHTMLPages {
				dupPenalty := max(5, proportionalPenalty(duplicateTitlePages, indexableHTMLPages, 20))
				metadataScore = clampScore(metadataScore - dupPenalty)
				addFinding(AuditFinding{
					Code:           "DUPLICATE_PAGE_TITLES",
					Severity:       "medium",
					Category:       "metadata",
					ConflictType:   "AMBIGUOUS",
					URL:            targetURL,
					Title:          fmt.Sprintf("%d indexable URLs share duplicate <title> tags", duplicateTitlePages),
					Detail:         "Multiple distinct URLs returned identical HTML <title> values, indicating missing route-specific SSR metadata or SPA shell fallbacks.",
					Recommendation: "Render unique, topic-specific <title> and <meta name=\"description\"> tags per URL on the server.",
				})
			}

			if missingOGPages > 0 && pagesWithOG*2 < indexableHTMLPages {
				addFinding(AuditFinding{
					Code:           "LOW_OPENGRAPH_COVERAGE",
					Severity:       "low",
					Category:       "metadata",
					ConflictType:   "MISSING",
					URL:            targetURL,
					Title:          fmt.Sprintf("Low OpenGraph metadata coverage (%d of %d indexable pages)", pagesWithOG, indexableHTMLPages),
					Detail:         "Pages omit og:title, og:description, or og:site_name used by AI citation cards and social previews.",
					Recommendation: "Emit og:title, og:description, og:url, and og:site_name on every indexable page.",
				})
			}

			titlePenalty := proportionalPenalty(missingTitlePages, indexableHTMLPages, 35)
			descPenalty := proportionalPenalty(missingDescPages, indexableHTMLPages, 25)
			canonPenalty := proportionalPenalty(missingCanonicalPages, indexableHTMLPages, 20)
			h1Penalty := proportionalPenalty(missingH1Pages, indexableHTMLPages, 10)
			ogPenalty := proportionalPenalty(missingOGPages, indexableHTMLPages, 10)
			metadataScore = clampScore(metadataScore - titlePenalty - descPenalty - canonPenalty - h1Penalty - ogPenalty)
		}

		nonRateLimited := max(1, successfulHTMLPages+brokenPages)
		brokenPenalty := proportionalPenalty(brokenPages, nonRateLimited, 80)
		thinPenalty := 0
		slowPenalty := 0
		if indexableHTMLPages > 0 {
			thinPenalty = proportionalPenalty(thinPages, indexableHTMLPages, 40)
			slowPenalty = proportionalPenalty(slowPages, indexableHTMLPages, 10)
		}
		redirectPenalty := proportionalPenalty(redirectChainPages, nonRateLimited, 15)
		techScore = clampScore(techScore - brokenPenalty - thinPenalty - redirectPenalty - slowPenalty)
	} else if rateLimitedPages > 0 && brokenPages == 0 {
		structuredScore = 0
		metadataScore = 0
		techScore = 30
	} else if len(pages) > 0 {
		crawlScore = 0
		structuredScore = 0
		metadataScore = 0
		techScore = 0
	}

	// Exact weighted overall score:
	// 30% Crawlability + 25% Structured Data + 25% Metadata + 20% Technical Health = 100%
	overall := clampScore(int(math.Round(float64(crawlScore*30+structuredScore*25+metadataScore*25+techScore*20) / 100.0)))

	if collectFindings && len(findings) > 1 {
		sevOrder := map[string]int{"critical": 0, "high": 1, "medium": 2, "low": 3}
		slices.SortStableFunc(findings, func(a, b AuditFinding) int {
			if sevOrder[a.Severity] != sevOrder[b.Severity] {
				return sevOrder[a.Severity] - sevOrder[b.Severity]
			}
			return strings.Compare(a.Code, b.Code)
		})
	}

	var avgLatency int64
	if successfulHTMLPages > 0 {
		avgLatency = int64(math.Round(float64(totalLatencyMs) / float64(successfulHTMLPages)))
	}

	shownJSONLDPages := indexablePagesWithJSONLD
	if indexableHTMLPages == 0 {
		shownJSONLDPages = allPagesWithJSONLD
	}

	metrics := &ScoreMetrics{
		EvaluatedPages:       len(pages),
		IndexablePages:       indexableHTMLPages,
		NoIndexPages:         totalNoIndexPages,
		SitemapNoIndexPages:  sitemapNoIndexPages,
		BrokenPages:          brokenPages,
		RateLimitedPages:     rateLimitedPages,
		ThinPages:            thinPages,
		SlowPages:            slowPages,
		RedirectChainPages:   redirectChainPages,
		AllowedAIBots:        allowedBots,
		TotalAIBots:          totalBots,
		PagesWithJSONLD:      shownJSONLDPages,
		JSONLDErrorPages:     jsonLDErrPages,
		HasPrimaryEntity:     hasOrgOrWebsiteSchema,
		HasEntityDescription: hasEntityDescription,
		HasSameAs:            hasSameAs,
		PagesWithTitle:       pagesWithTitle,
		PagesWithMetaDesc:    pagesWithDesc,
		PagesWithCanonical:   pagesWithCanonical,
		PagesWithH1:          pagesWithH1,
		PagesWithOpenGraph:   pagesWithOG,
		DuplicateTitlePages:  duplicateTitlePages,
		AvgLatencyMs:         avgLatency,
	}

	return ScoreBreakdown{
		Overall:         overall,
		Crawlability:    crawlScore,
		StructuredData:  structuredScore,
		Metadata:        metadataScore,
		TechnicalHealth: techScore,
		Metrics:         metrics,
	}, findings
}

func isPrimaryBrandOrSiteSchema(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "organization", "corporation", "brand", "onlinestore", "localbusiness", "jewelrystore", "store", "softwareapplication", "webapplication", "mobileapplication", "product", "service", "website":
		return true
	default:
		return false
	}
}

func isEntityAuthoritySchema(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "organization", "corporation", "brand", "onlinestore", "localbusiness", "jewelrystore", "store", "person":
		return true
	default:
		return false
	}
}

func hasExplicitNoAIDirective(directive string) bool {
	lower := strings.ToLower(directive)
	return strings.Contains(lower, "noai") || strings.Contains(lower, "noimageai")
}

func proportionalPenalty(badCount, totalCount, maxWeight int) int {
	if badCount <= 0 || totalCount <= 0 || maxWeight <= 0 {
		return 0
	}
	raw := int(math.Ceil(float64(badCount) / float64(totalCount) * float64(maxWeight)))
	if raw < 1 {
		return 1
	}
	if raw > maxWeight {
		return maxWeight
	}
	return raw
}

func clampScore(v int) int {
	if v < 0 {
		return 0
	}
	if v > 100 {
		return 100
	}
	return v
}

func isHTMLContentType(ct string) bool {
	lower := strings.ToLower(ct)
	return strings.Contains(lower, "text/html") || strings.Contains(lower, "application/xhtml")
}

func nonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}
