// internal/crawler/types.go — Core configuration, request, and report models for the Engenox Website Crawler.

package crawler

import "time"

const (
	DefaultMaxPages    = 10
	HardMaxPages       = 25000
	DefaultMaxDepth    = 2
	HardMaxDepth       = 16
	DefaultConcurrency = 2
	HardMaxConcurrency = 8
	MaxBodyBytes       = 2 << 20 // 2 MiB safety cap per HTML document
	// DefaultUserAgent follows the Googlebot/Bingbot "Mozilla/5.0 (compatible; Bot/x.y; +url)" convention: it still
	// openly identifies Engenox, but CDN/WAF bot-management (Cloudflare, Shopify) treats it as a well-formed crawler
	// instead of a malformed non-browser client, which previously triggered immediate HTTP 429 throttling.
	DefaultUserAgent = "Mozilla/5.0 (compatible; EngenoxBot/1.0; +https://engenox.com/bot)"
	// RobotsProductToken is the RFC 9309 product token matched against robots.txt `User-agent:` groups.
	RobotsProductToken = "EngenoxBot/1.0"
)

// CrawlRequest defines the input parameters for a website AI-readiness crawl.
type CrawlRequest struct {
	URL                string `json:"url"`
	MaxPages           int    `json:"maxPages,omitempty"`
	CrawlAll           bool   `json:"crawlAll,omitempty"`
	MaxDepth           int    `json:"maxDepth,omitempty"`
	Concurrency        int    `json:"concurrency,omitempty"`
	RespectRobots      *bool  `json:"respectRobots,omitempty"`
	PrioritizeIdentity bool   `json:"prioritizeIdentity,omitempty"`
	Stream             bool   `json:"stream,omitempty"`
}

// Config bounds crawler network behavior, timeouts, and SSRF policy.
type Config struct {
	UserAgent       string
	RequestTimeout  time.Duration
	TotalTimeout    time.Duration
	MaxBodyBytes    int64
	MaxPages        int
	MaxDepth        int
	Concurrency     int
	AllowPrivateIPs bool
}

// DefaultConfig returns production-safe crawler limits with strict SSRF protection.
func DefaultConfig() Config {
	return Config{
		UserAgent:       DefaultUserAgent,
		RequestTimeout:  20 * time.Second,
		TotalTimeout:    45 * time.Second,
		MaxBodyBytes:    MaxBodyBytes,
		MaxPages:        DefaultMaxPages,
		MaxDepth:        DefaultMaxDepth,
		Concurrency:     DefaultConcurrency,
		AllowPrivateIPs: false,
	}
}

// JSONLDEntity represents structured schema.org entity data extracted from JSON-LD script blocks.
type JSONLDEntity struct {
	Types             []string `json:"types"`
	Name              string   `json:"name,omitempty"`
	LegalName         string   `json:"legalName,omitempty"`
	AlternateName     string   `json:"alternateName,omitempty"`
	URL               string   `json:"url,omitempty"`
	Description       string   `json:"description,omitempty"`
	Slogan            string   `json:"slogan,omitempty"`
	FoundingDate      string   `json:"foundingDate,omitempty"`
	Founders          []string `json:"founders,omitempty"`
	Address           string   `json:"address,omitempty"`
	NumberOfEmployees string   `json:"numberOfEmployees,omitempty"`
	Industry          string   `json:"industry,omitempty"`
	SameAs            []string `json:"sameAs,omitempty"`
	Logo              string   `json:"logo,omitempty"`
}

// PageResult captures extracted HTML5, metadata, canonical, structured data, and HTTP metrics for one page.
type PageResult struct {
	URL             string            `json:"url"`
	FinalURL        string            `json:"finalUrl"`
	StatusCode      int               `json:"statusCode"`
	RedirectCount   int               `json:"redirectCount"`
	LatencyMs       int64             `json:"latencyMs"`
	ContentType     string            `json:"contentType"`
	Title           string            `json:"title,omitempty"`
	MetaDescription string            `json:"metaDescription,omitempty"`
	CanonicalURL    string            `json:"canonicalUrl,omitempty"`
	CanonicalStatus string            `json:"canonicalStatus"` // self | other | missing
	MetaRobots      string            `json:"metaRobots,omitempty"`
	XRobotsTag      string            `json:"xRobotsTag,omitempty"`
	NoIndex         bool              `json:"noIndex"`
	OpenGraph       map[string]string `json:"openGraph,omitempty"`
	H1s             []string          `json:"h1s,omitempty"`
	H2Count         int               `json:"h2Count"`
	WordCount       int               `json:"wordCount"`
	BodyExcerpt     string            `json:"-"`
	TextSnippet     string            `json:"textSnippet,omitempty"`
	HTMLBytes       int               `json:"htmlBytes"`
	JSONLDTypes     []string          `json:"jsonLdTypes,omitempty"`
	JSONLDEntities  []JSONLDEntity    `json:"jsonLdEntities,omitempty"`
	JSONLDErrors    []string          `json:"jsonLdErrors,omitempty"`
	InternalLinks   int               `json:"internalLinks"`
	Depth           int               `json:"depth"`
	FromCache       bool              `json:"fromCache,omitempty"`
	RateLimited     bool              `json:"rateLimited,omitempty"`
	RetryCount      int               `json:"retryCount,omitempty"`
	Error           string            `json:"error,omitempty"`
}

// BotAccessResult describes RFC 9309 robots.txt evaluation for one crawler user-agent.
type BotAccessResult struct {
	Bot               string  `json:"bot"`
	Allowed           bool    `json:"allowed"`
	MatchedRule       string  `json:"matchedRule,omitempty"`
	CrawlDelaySeconds float64 `json:"crawlDelaySeconds,omitempty"`
}

// RobotsReport summarizes robots.txt presence, parsed rules, sitemaps, and AI bot access.
type RobotsReport struct {
	Found       bool              `json:"found"`
	URL         string            `json:"url"`
	StatusCode  int               `json:"statusCode"`
	Sitemaps    []string          `json:"sitemaps,omitempty"`
	BotAccess   []BotAccessResult `json:"botAccess"`
	CrawlDelayS float64           `json:"crawlDelaySeconds,omitempty"`
	Error       string            `json:"error,omitempty"`
}

// LlmsTxtReport captures /llms.txt presence, soft-404 verification, and parsed structure.
type LlmsTxtReport struct {
	Found      bool     `json:"found"`
	URL        string   `json:"url"`
	StatusCode int      `json:"statusCode,omitempty"`
	Title      string   `json:"title,omitempty"`
	Summary    string   `json:"summary,omitempty"`
	LinkCount  int      `json:"linkCount"`
	Links      []string `json:"links,omitempty"`
	Soft404    bool     `json:"soft404"`
	Reason     string   `json:"reason,omitempty"`
}

// SitemapReport summarizes XML sitemap / sitemapindex discovery.
type SitemapReport struct {
	Found           bool     `json:"found"`
	URLs            []string `json:"urls,omitempty"`
	DiscoveredPages int      `json:"discoveredPages"`
}

// AuditFinding identifies a specific AI-readiness issue mapped to canonical ConflictType taxonomy.
type AuditFinding struct {
	Code           string `json:"code"`
	Severity       string `json:"severity"`     // critical | high | medium | low
	Category       string `json:"category"`     // crawlability | structured_data | metadata | technical_health
	ConflictType   string `json:"conflictType"` // STALE | WRONG | MISSING | AMBIGUOUS | COMPETITOR_DISTORTION
	URL            string `json:"url"`
	Title          string `json:"title"`
	Detail         string `json:"detail"`
	Recommendation string `json:"recommendation"`
}

// ScoreMetrics provides exact live measured evidence counts backing the four dimension scores.
type ScoreMetrics struct {
	EvaluatedPages       int   `json:"evaluatedPages"`
	IndexablePages       int   `json:"indexablePages"`
	NoIndexPages         int   `json:"noIndexPages,omitempty"`
	SitemapNoIndexPages  int   `json:"sitemapNoIndexPages,omitempty"`
	BrokenPages          int   `json:"brokenPages,omitempty"`
	RateLimitedPages     int   `json:"rateLimitedPages,omitempty"`
	ThinPages            int   `json:"thinPages,omitempty"`
	SlowPages            int   `json:"slowPages,omitempty"`
	RedirectChainPages   int   `json:"redirectChainPages,omitempty"`
	AllowedAIBots        int   `json:"allowedAiBots"`
	TotalAIBots          int   `json:"totalAiBots"`
	PagesWithJSONLD      int   `json:"pagesWithJsonLd"`
	JSONLDErrorPages     int   `json:"jsonLdErrorPages,omitempty"`
	HasPrimaryEntity     bool  `json:"hasPrimaryEntity"`
	HasEntityDescription bool  `json:"hasEntityDescription"`
	HasSameAs            bool  `json:"hasSameAs"`
	PagesWithTitle       int   `json:"pagesWithTitle"`
	PagesWithMetaDesc    int   `json:"pagesWithMetaDesc"`
	PagesWithCanonical   int   `json:"pagesWithCanonical"`
	PagesWithH1          int   `json:"pagesWithH1"`
	PagesWithOpenGraph   int   `json:"pagesWithOpenGraph"`
	DuplicateTitlePages  int   `json:"duplicateTitlePages,omitempty"`
	AvgLatencyMs         int64 `json:"avgLatencyMs,omitempty"`
}

// ScoreBreakdown holds 0-100 AI-readiness scores across four core dimensions plus overall weighted score.
type ScoreBreakdown struct {
	Overall         int           `json:"overall"`
	Crawlability    int           `json:"crawlability"`
	StructuredData  int           `json:"structuredData"`
	Metadata        int           `json:"metadata"`
	TechnicalHealth int           `json:"technicalHealth"`
	Metrics         *ScoreMetrics `json:"metrics,omitempty"`
}

// MetricsCount returns the number of evaluated pages recorded in ScoreBreakdown.Metrics.
func (s ScoreBreakdown) MetricsCount() int {
	if s.Metrics == nil {
		return 0
	}
	return s.Metrics.EvaluatedPages
}

// BrandFieldEvidence holds one deterministically extracted Brand Card field and its source provenance.
type BrandFieldEvidence struct {
	Value      string  `json:"value,omitempty"`
	Confidence float64 `json:"confidence"`
	SourceType string  `json:"sourceType,omitempty"` // json_ld | open_graph | html_meta | llms_txt | page_text | llm_grounded
	SourceURL  string  `json:"sourceUrl,omitempty"`
	Quote      string  `json:"quote,omitempty"`
}

// ExtractedBrandProfile holds grounded entity identity attributes synthesized from crawled site signals.
type ExtractedBrandProfile struct {
	Name         BrandFieldEvidence `json:"name"`
	EntityType   BrandFieldEvidence `json:"entityType"`
	Website      BrandFieldEvidence `json:"website"`
	Description  BrandFieldEvidence `json:"description"`
	Founded      BrandFieldEvidence `json:"founded"`
	Founders     []string           `json:"founders,omitempty"`
	FoundersMeta BrandFieldEvidence `json:"foundersMeta"`
	Employees    BrandFieldEvidence `json:"employees"`
	Industry     BrandFieldEvidence `json:"industry"`
	Headquarters BrandFieldEvidence `json:"headquarters"`
	SameAs       []string           `json:"sameAs,omitempty"`
	BuyerQueries []string           `json:"buyerQueries,omitempty"`
}

// CrawlReport is the complete structured output of a website AI-readiness crawl.
type CrawlReport struct {
	TargetURL       string                 `json:"targetUrl"`
	RootOrigin      string                 `json:"rootOrigin"`
	TenantID        string                 `json:"tenantId"`
	CrawledAt       string                 `json:"crawledAt"`
	DurationMs      int64                  `json:"durationMs"`
	PagesCrawled    int                    `json:"pagesCrawled"`
	CachedPages     int                    `json:"cachedPages,omitempty"`
	DiscoveredCount int                    `json:"discoveredCount,omitempty"`
	CrawlAll        bool                   `json:"crawlAll,omitempty"`
	TruncatedReason string                 `json:"truncatedReason,omitempty"`
	Score           ScoreBreakdown         `json:"score"`
	Robots          RobotsReport           `json:"robots"`
	LlmsTxt         LlmsTxtReport          `json:"llmsTxt"`
	Sitemap         SitemapReport          `json:"sitemap"`
	Pages           []PageResult           `json:"pages"`
	Findings        []AuditFinding         `json:"findings"`
	BrandProfile    *ExtractedBrandProfile `json:"brandProfile,omitempty"`
}

// CrawlProgressEvent is streamed as NDJSON during real-time crawls when CrawlRequest.Stream is true.
type CrawlProgressEvent struct {
	Phase           string         `json:"phase"` // started | robots_done | llms_done | sitemap_done | page_crawled | backoff | complete | error
	TargetURL       string         `json:"targetUrl,omitempty"`
	MaxPages        int            `json:"maxPages,omitempty"`
	CrawlAll        bool           `json:"crawlAll,omitempty"`
	MaxDepth        int            `json:"maxDepth,omitempty"`
	CrawledCount    int            `json:"crawledCount,omitempty"`
	QueuedCount     int            `json:"queuedCount,omitempty"`
	DiscoveredCount int            `json:"discoveredCount,omitempty"`
	ElapsedMs       int64          `json:"elapsedMs,omitempty"`
	Message         string         `json:"message,omitempty"`
	Robots          *RobotsReport   `json:"robots,omitempty"`
	LlmsTxt         *LlmsTxtReport  `json:"llmsTxt,omitempty"`
	Sitemap         *SitemapReport  `json:"sitemap,omitempty"`
	Score           *ScoreBreakdown `json:"score,omitempty"`
	Page            *PageResult     `json:"page,omitempty"`
	Report          *CrawlReport    `json:"report,omitempty"`
	Error           string         `json:"error,omitempty"`
}
