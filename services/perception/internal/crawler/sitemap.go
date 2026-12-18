// internal/crawler/sitemap.go — XML sitemap/sitemapindex parser (incl. gzip) and llms.txt parser with strict soft-404 guard.

package crawler

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/xml"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
)

const (
	maxChildSitemaps   = 100
	maxSitemapURLs     = 25000
	maxSitemapXMLBytes = 16 << 20 // 16 MiB uncompressed XML limit per sitemap file
)

var disallowedLlmsContentTypes = []string{
	"text/html",
	"application/xhtml",
	"application/json",
	"application/ld+json",
	"application/xml",
	"text/xml",
	"javascript",
	"ecmascript",
	"text/css",
	"image/",
	"audio/",
	"video/",
	"font/",
	"application/pdf",
	"application/zip",
}

var htmlSniffMarkers = []string{
	"<!doctype html",
	"<html",
	"<head",
	"<body",
	"<script",
	"<meta ",
	"<title>",
	"<div",
	"<style",
}

var soft404Phrases = []string{
	"404 not found",
	"page not found",
	"file not found",
	"error 404",
	"cannot get /llms.txt",
	"the requested url was not found",
	"no route matches",
	"resource not found",
	"just a moment...",
	"attention required! | cloudflare",
	"access denied",
}

// ParseLlmsTxt parses Markdown /llms.txt content per llmstxt.org, rejecting HTML/JSON/redirect/plain-text soft-404 responses.
func ParseLlmsTxt(rawURL, body, contentType string) LlmsTxtReport {
	report := LlmsTxtReport{
		URL:   rawURL,
		Links: make([]string, 0),
	}

	lowerCT := strings.ToLower(strings.TrimSpace(contentType))
	for _, badCT := range disallowedLlmsContentTypes {
		if strings.Contains(lowerCT, badCT) {
			report.Soft404 = true
			report.Found = false
			report.Reason = "returned non-Markdown Content-Type (" + contentType + ")"
			return report
		}
	}

	trimmed := strings.TrimSpace(strings.TrimPrefix(body, "\xef\xbb\xbf"))
	if trimmed == "" {
		return report
	}

	lowerSample := strings.ToLower(trimmed)
	if len(lowerSample) > 1024 {
		lowerSample = lowerSample[:1024]
	}

	// Reject HTML shells/fragments even when mislabeled as text/plain or application/octet-stream
	for _, marker := range htmlSniffMarkers {
		if strings.Contains(lowerSample, marker) {
			report.Soft404 = true
			report.Found = false
			report.Reason = "returned HTML document instead of plain-text Markdown /llms.txt"
			return report
		}
	}

	// Reject JSON or XML error payloads served with HTTP 200
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") || strings.HasPrefix(lowerSample, "<?xml") {
		report.Soft404 = true
		report.Found = false
		report.Reason = "returned JSON/XML payload instead of Markdown /llms.txt"
		return report
	}

	// Reject short plain-text 404 / WAF challenge responses served with HTTP 200
	if len(trimmed) < 600 {
		if lowerSample == "not found" || lowerSample == "404" {
			report.Soft404 = true
			report.Found = false
			report.Reason = "returned plain-text 404 Not Found body with HTTP 200"
			return report
		}
		for _, phrase := range soft404Phrases {
			if strings.Contains(lowerSample, phrase) {
				report.Soft404 = true
				report.Found = false
				report.Reason = "returned soft-404 error copy (" + phrase + ") with HTTP 200"
				return report
			}
		}
	}

	lines := strings.Split(trimmed, "\n")
	var summaryParts []string
	headingCount := 0
	bulletRefCount := 0

	for _, line := range lines {
		lineTrim := strings.TrimSpace(line)
		if lineTrim == "" {
			continue
		}
		if strings.HasPrefix(lineTrim, "# ") {
			headingCount++
			if report.Title == "" {
				report.Title = strings.TrimSpace(strings.TrimPrefix(lineTrim, "# "))
			}
			continue
		}
		if strings.HasPrefix(lineTrim, "## ") || strings.HasPrefix(lineTrim, "### ") {
			headingCount++
		}
		if strings.HasPrefix(lineTrim, ">") {
			quote := strings.TrimSpace(strings.TrimPrefix(lineTrim, ">"))
			if quote != "" {
				summaryParts = append(summaryParts, quote)
			}
			continue
		}
		if (strings.HasPrefix(lineTrim, "- ") || strings.HasPrefix(lineTrim, "* ")) &&
			(strings.Contains(lineTrim, "http://") || strings.Contains(lineTrim, "https://") || strings.Contains(lineTrim, "](/")) {
			bulletRefCount++
		}

		// Extract markdown links: [label](url)
		rest := lineTrim
		for {
			openIdx := strings.Index(rest, "](")
			if openIdx < 0 {
				break
			}
			after := rest[openIdx+2:]
			closeIdx := strings.IndexByte(after, ')')
			if closeIdx < 0 {
				break
			}
			href := strings.TrimSpace(after[:closeIdx])
			// Strip optional link title `url "title"`
			if space := strings.IndexByte(href, ' '); space > 0 {
				href = href[:space]
			}
			if href != "" {
				report.Links = append(report.Links, href)
			}
			rest = after[closeIdx+1:]
		}
	}

	report.Summary = strings.Join(summaryParts, " ")
	report.LinkCount = len(report.Links)

	// Per llmstxt.org spec, a valid /llms.txt must expose Markdown structure (heading, markdown links, or URL list items)
	if headingCount == 0 && report.LinkCount == 0 && bulletRefCount == 0 {
		report.Soft404 = true
		report.Found = false
		report.Title = ""
		report.Summary = ""
		report.Reason = "HTTP 200 response lacked Markdown headings (# Title) or resource links required by llmstxt.org"
		return report
	}

	report.Found = true
	return report
}

// FetchLlmsTxt fetches and validates /llms.txt for rootURL.
func FetchLlmsTxt(ctx context.Context, client *http.Client, cfg Config, rootURL *url.URL) LlmsTxtReport {
	return fetchLlmsTxtPaced(ctx, client, cfg, rootURL, nil, nil)
}

func fetchLlmsTxtPaced(ctx context.Context, client *http.Client, cfg Config, rootURL *url.URL, pacer *hostPacer, cache *crawlCache) LlmsTxtReport {
	llmsURL := rootURL.Scheme + "://" + rootURL.Host + "/llms.txt"
	report := LlmsTxtReport{URL: llmsURL}

	cached, hasCached := cache.getMeta(llmsURL)

	buildReq := func() (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, llmsURL, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", cfg.UserAgent)
		req.Header.Set("Accept", "text/plain, text/markdown;q=0.9, */*;q=0.1")
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		if hasCached {
			applyConditionalHeaders(req, cached.etag, cached.lastModified)
		}
		return req, nil
	}

	var (
		resp *http.Response
		err  error
	)
	if pacer != nil {
		resp, _, _, _, err = pacer.doWithRetry(ctx, client, buildReq)
	} else {
		var req *http.Request
		req, err = buildReq()
		if err == nil {
			resp, err = client.Do(req)
		}
	}
	if err != nil {
		return report
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusNotModified && hasCached {
		parsed := ParseLlmsTxt(llmsURL, string(cached.body), cached.contentType)
		parsed.StatusCode = http.StatusOK
		return parsed
	}

	report.StatusCode = resp.StatusCode
	if resp.StatusCode != http.StatusOK {
		return report
	}

	// Reject redirect soft-404s (e.g. /llms.txt -> / or /404)
	if resp.Request != nil && resp.Request.URL != nil {
		finalPath := strings.TrimSuffix(strings.ToLower(resp.Request.URL.Path), "/")
		if finalPath != "/llms.txt" && !strings.HasSuffix(finalPath, "/llms.txt") {
			report.Soft404 = true
			report.Found = false
			report.Reason = "redirected from /llms.txt to " + resp.Request.URL.String()
			return report
		}
	}

	raw, err := io.ReadAll(io.LimitReader(resp.Body, cfg.MaxBodyBytes))
	if err != nil {
		return report
	}

	ct := resp.Header.Get("Content-Type")
	cache.putMeta(llmsURL, cachedMetaEntry{
		etag:         resp.Header.Get("ETag"),
		lastModified: resp.Header.Get("Last-Modified"),
		body:         raw,
		contentType:  ct,
		finalURL:     llmsURL,
	})

	parsed := ParseLlmsTxt(llmsURL, string(raw), ct)
	parsed.StatusCode = resp.StatusCode
	return parsed
}

// deferredSitemapLoader holds remaining child sitemaps from a large <sitemapindex> so preflight
// never fires 50+ XML requests upfront against strict CDN/Shopify rate limiters, while still allowing
// CrawlAll (or deep bounded crawls) to lazily stream remaining child sitemaps on demand.
type deferredSitemapLoader struct {
	client          *http.Client
	cfg             Config
	rootURL         *url.URL
	pacer           *hostPacer
	cache           *crawlCache
	pendingChildren []string
	visitedSitemaps map[string]bool
	seenDiscovered  map[string]bool
	fetchedCount    int
	totalDiscovered int
}

func (d *deferredSitemapLoader) hasMore() bool {
	return d != nil &&
		len(d.pendingChildren) > 0 &&
		d.fetchedCount < maxChildSitemaps &&
		d.totalDiscovered < maxSitemapURLs
}

func (d *deferredSitemapLoader) fetchNext(ctx context.Context) (smURL string, newURLs []string, ok bool) {
	for d.hasMore() {
		cand := d.pendingChildren[0]
		d.pendingChildren = d.pendingChildren[1:]
		if d.visitedSitemaps[cand] {
			continue
		}
		d.visitedSitemaps[cand] = true

		childMaps, pageURLs, fetchedOK := fetchSingleSitemap(ctx, d.client, d.cfg, cand, d.rootURL, d.pacer, d.cache)
		if !fetchedOK {
			continue
		}
		d.fetchedCount++
		if len(childMaps) > 0 {
			sortChildSitemaps(childMaps)
			for _, child := range childMaps {
				if !d.visitedSitemaps[child] && len(d.pendingChildren) < maxChildSitemaps {
					d.pendingChildren = append(d.pendingChildren, child)
				}
			}
		}
		for _, page := range pageURLs {
			if d.totalDiscovered >= maxSitemapURLs {
				break
			}
			if !d.seenDiscovered[page] {
				d.seenDiscovered[page] = true
				d.totalDiscovered++
				newURLs = append(newURLs, page)
			}
		}
		return cand, newURLs, true
	}
	return "", nil, false
}

// childSitemapPriority orders high-signal structural/brand child sitemaps ahead of multi-thousand SKU shards.
func childSitemapPriority(smURL string) int {
	lower := strings.ToLower(smURL)
	switch {
	case strings.Contains(lower, "page"):
		return 100
	case strings.Contains(lower, "doc") || strings.Contains(lower, "guide"):
		return 95
	case strings.Contains(lower, "collection") || strings.Contains(lower, "categor") || strings.Contains(lower, "solution") || strings.Contains(lower, "service"):
		return 85
	case strings.Contains(lower, "blog") || strings.Contains(lower, "article") || strings.Contains(lower, "news"):
		return 70
	case strings.Contains(lower, "product") || strings.Contains(lower, "item") || strings.Contains(lower, "tag"):
		return 40
	default:
		return 55
	}
}

func sortChildSitemaps(urls []string) {
	if len(urls) <= 1 {
		return
	}
	sort.SliceStable(urls, func(i, j int) bool {
		return childSitemapPriority(urls[i]) > childSitemapPriority(urls[j])
	})
}

// FetchSitemaps discovers and parses XML sitemaps (including sitemapindex and .gz) returning normalized same-origin URLs.
func FetchSitemaps(ctx context.Context, client *http.Client, cfg Config, rootURL *url.URL, declaredURLs []string) (SitemapReport, []string) {
	rep, urls, _ := fetchSitemapsPaced(ctx, client, cfg, rootURL, declaredURLs, nil, nil, maxSitemapURLs)
	return rep, urls
}

func fetchSitemapsPaced(
	ctx context.Context,
	client *http.Client,
	cfg Config,
	rootURL *url.URL,
	declaredURLs []string,
	pacer *hostPacer,
	cache *crawlCache,
	preflightURLBudget int,
) (SitemapReport, []string, *deferredSitemapLoader) {
	if preflightURLBudget <= 0 || preflightURLBudget > maxSitemapURLs {
		preflightURLBudget = maxSitemapURLs
	}

	standardFallbacks := []string{
		rootURL.Scheme + "://" + rootURL.Host + "/sitemap.xml",
		rootURL.Scheme + "://" + rootURL.Host + "/sitemap_index.xml",
	}

	candidates := make([]string, 0, len(declaredURLs)+2)
	seenCand := make(map[string]bool)

	addCand := func(raw string) {
		norm, parsed, err := NormalizeURL(raw, rootURL)
		if err != nil || parsed == nil {
			return
		}
		if !IsSameOrigin(parsed, rootURL) {
			return
		}
		if !seenCand[norm] {
			seenCand[norm] = true
			candidates = append(candidates, norm)
		}
	}

	for _, s := range declaredURLs {
		addCand(s)
	}
	for _, fb := range standardFallbacks {
		addCand(fb)
	}

	report := SitemapReport{URLs: make([]string, 0)}
	discovered := make([]string, 0)
	seenDiscovered := make(map[string]bool)
	visitedSitemaps := make(map[string]bool)

	queue := make([]string, 0, len(candidates)+maxChildSitemaps)
	// Try declared sitemaps first; only try standard fallbacks if declared ones aren't found
	declaredCount := 0
	for _, s := range declaredURLs {
		if norm, parsed, err := NormalizeURL(s, rootURL); err == nil && parsed != nil && IsSameOrigin(parsed, rootURL) {
			queue = append(queue, norm)
			declaredCount++
		}
	}
	if declaredCount == 0 {
		queue = append(queue, candidates...)
	}

	fetchedCount := 0
	triedFallbacks := declaredCount == 0

	for len(queue) > 0 && fetchedCount < maxChildSitemaps+len(candidates) && len(discovered) < maxSitemapURLs {
		// Once we have discovered enough URLs for preflight, defer any remaining child sitemaps
		// to on-demand lazy loading so we don't burn the origin's rate-limit burst bucket upfront.
		if report.Found && len(discovered) >= preflightURLBudget {
			break
		}

		smURL := queue[0]
		queue = queue[1:]
		if visitedSitemaps[smURL] {
			if len(queue) == 0 && !report.Found && !triedFallbacks {
				triedFallbacks = true
				queue = append(queue, standardFallbacks...)
			}
			continue
		}
		visitedSitemaps[smURL] = true

		childMaps, pageURLs, ok := fetchSingleSitemap(ctx, client, cfg, smURL, rootURL, pacer, cache)
		if !ok {
			if len(queue) == 0 && !report.Found && !triedFallbacks {
				triedFallbacks = true
				queue = append(queue, standardFallbacks...)
			}
			continue
		}
		report.Found = true
		report.URLs = append(report.URLs, smURL)
		fetchedCount++

		if len(childMaps) > 0 {
			sortChildSitemaps(childMaps)
			for _, child := range childMaps {
				if !visitedSitemaps[child] && len(queue) < maxChildSitemaps {
					queue = append(queue, child)
				}
			}
		}
		for _, page := range pageURLs {
			if len(discovered) >= maxSitemapURLs {
				break
			}
			if !seenDiscovered[page] {
				seenDiscovered[page] = true
				discovered = append(discovered, page)
			}
		}
	}

	report.DiscoveredPages = len(discovered)

	var deferred *deferredSitemapLoader
	if len(queue) > 0 {
		remaining := make([]string, 0, len(queue))
		for _, qURL := range queue {
			if !visitedSitemaps[qURL] {
				remaining = append(remaining, qURL)
			}
		}
		if len(remaining) > 0 {
			deferred = &deferredSitemapLoader{
				client:          client,
				cfg:             cfg,
				rootURL:         rootURL,
				pacer:           pacer,
				cache:           cache,
				pendingChildren: remaining,
				visitedSitemaps: visitedSitemaps,
				seenDiscovered:  seenDiscovered,
				fetchedCount:    fetchedCount,
				totalDiscovered: len(discovered),
			}
		}
	}

	return report, discovered, deferred
}

func fetchSingleSitemap(
	ctx context.Context,
	client *http.Client,
	cfg Config,
	smURL string,
	rootURL *url.URL,
	pacer *hostPacer,
	cache *crawlCache,
) ([]string, []string, bool) {
	cached, hasCached := cache.getMeta(smURL)

	buildReq := func() (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, smURL, nil)
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", cfg.UserAgent)
		req.Header.Set("Accept", "application/xml, text/xml;q=0.9, */*;q=0.1")
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		if hasCached {
			applyConditionalHeaders(req, cached.etag, cached.lastModified)
		}
		return req, nil
	}

	var (
		resp *http.Response
		err  error
	)
	if pacer != nil {
		resp, _, _, _, err = pacer.doWithRetry(ctx, client, buildReq)
	} else {
		var req *http.Request
		req, err = buildReq()
		if err == nil {
			resp, err = client.Do(req)
		}
	}
	if err != nil {
		return nil, nil, false
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode == http.StatusNotModified && hasCached {
		return ParseSitemapXML(cached.body, rootURL)
	}

	if resp.StatusCode != http.StatusOK {
		return nil, nil, false
	}

	limitBytes := cfg.MaxBodyBytes
	if limitBytes < maxSitemapXMLBytes {
		limitBytes = maxSitemapXMLBytes
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limitBytes))
	if err != nil || len(raw) == 0 {
		return nil, nil, false
	}

	isGzip := strings.Contains(strings.ToLower(resp.Header.Get("Content-Encoding")), "gzip") ||
		strings.HasSuffix(strings.ToLower(smURL), ".gz") ||
		(len(raw) >= 2 && raw[0] == 0x1f && raw[1] == 0x8b)
	if isGzip {
		gz, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, nil, false
		}
		defer func() { _ = gz.Close() }()
		uncompressed, err := io.ReadAll(io.LimitReader(gz, limitBytes))
		if err != nil {
			return nil, nil, false
		}
		raw = uncompressed
	}

	cache.putMeta(smURL, cachedMetaEntry{
		etag:         resp.Header.Get("ETag"),
		lastModified: resp.Header.Get("Last-Modified"),
		body:         raw,
		contentType:  resp.Header.Get("Content-Type"),
		finalURL:     smURL,
	})

	return ParseSitemapXML(raw, rootURL)
}

// ParseSitemapXML streams either <sitemapindex> or <urlset> XML bytes into child sitemaps and page URLs.
// Streaming token decoding ensures multi-megabyte sitemaps (10,000+ URLs) parse with minimal allocations
// and recover all complete <loc> entries even if an oversized file was capped at maxSitemapXMLBytes.
func ParseSitemapXML(raw []byte, rootURL *url.URL) ([]string, []string, bool) {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	dec.Strict = false

	var (
		children  []string
		pages     []string
		parentTag string
	)

	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch se := tok.(type) {
		case xml.StartElement:
			name := strings.ToLower(se.Name.Local)
			switch name {
			case "sitemap", "url":
				parentTag = name
			case "loc":
				if parentTag == "sitemap" || parentTag == "url" {
					var loc string
					if dErr := dec.DecodeElement(&loc, &se); dErr == nil {
						norm, parsed, nErr := NormalizeURL(loc, rootURL)
						if nErr == nil && parsed != nil && IsSameOrigin(parsed, rootURL) {
							if parentTag == "sitemap" {
								children = append(children, norm)
							} else if !IsSkippableAsset(parsed) {
								pages = append(pages, norm)
							}
						}
					}
				}
			}
		case xml.EndElement:
			name := strings.ToLower(se.Name.Local)
			if name == "sitemap" || name == "url" {
				parentTag = ""
			}
		}
	}

	if len(children) > 0 {
		return children, nil, true
	}
	if len(pages) > 0 {
		return nil, pages, true
	}
	return nil, nil, false
}
