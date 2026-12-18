// internal/crawler/cache.go — Bounded per-Engine conditional HTTP cache (ETag / Last-Modified -> 304 Not Modified).

package crawler

import (
	"maps"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	maxCachedPages = 4000
	maxCachedMeta  = 256
)

type cachedPageEntry struct {
	etag         string
	lastModified string
	statusCode   int
	contentType  string
	xRobotsTag   string
	finalURL     string
	redirects    int
	extracted    ExtractResult
	cachedAt     time.Time
}

type cachedMetaEntry struct {
	etag         string
	lastModified string
	body         []byte
	contentType  string
	finalURL     string
	cachedAt     time.Time
}

// crawlCache stores bounded ETag / Last-Modified validators and parsed payloads on an Engine
// instance so repeat crawls avoid re-downloading unchanged HTML, robots.txt, llms.txt, and sitemaps.
type crawlCache struct {
	mu    sync.RWMutex
	pages map[string]cachedPageEntry
	meta  map[string]cachedMetaEntry
}

func newCrawlCache() *crawlCache {
	return &crawlCache{
		pages: make(map[string]cachedPageEntry, 64),
		meta:  make(map[string]cachedMetaEntry, 16),
	}
}

func (c *crawlCache) getPage(urlKey string) (cachedPageEntry, bool) {
	if c == nil || urlKey == "" {
		return cachedPageEntry{}, false
	}
	c.mu.RLock()
	ent, ok := c.pages[urlKey]
	c.mu.RUnlock()
	if !ok {
		return cachedPageEntry{}, false
	}
	ent.extracted = cloneExtractResult(ent.extracted)
	return ent, true
}

func (c *crawlCache) putPage(urlKey string, entry cachedPageEntry) {
	if c == nil || urlKey == "" {
		return
	}
	if strings.TrimSpace(entry.etag) == "" && strings.TrimSpace(entry.lastModified) == "" {
		return
	}
	entry.cachedAt = time.Now()
	entry.extracted = cloneExtractResult(entry.extracted)

	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.pages) >= maxCachedPages {
		evictOldestPages(c.pages, maxCachedPages/8)
	}
	c.pages[urlKey] = entry
}

func (c *crawlCache) getMeta(urlKey string) (cachedMetaEntry, bool) {
	if c == nil || urlKey == "" {
		return cachedMetaEntry{}, false
	}
	c.mu.RLock()
	ent, ok := c.meta[urlKey]
	c.mu.RUnlock()
	if !ok {
		return cachedMetaEntry{}, false
	}
	ent.body = slices.Clone(ent.body)
	return ent, true
}

func (c *crawlCache) putMeta(urlKey string, entry cachedMetaEntry) {
	if c == nil || urlKey == "" {
		return
	}
	if strings.TrimSpace(entry.etag) == "" && strings.TrimSpace(entry.lastModified) == "" {
		return
	}
	entry.cachedAt = time.Now()
	entry.body = slices.Clone(entry.body)

	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.meta) >= maxCachedMeta {
		evictOldestMeta(c.meta, maxCachedMeta/4)
	}
	c.meta[urlKey] = entry
}

func applyConditionalHeaders(req *http.Request, etag, lastModified string) {
	if req == nil {
		return
	}
	if strings.TrimSpace(etag) != "" {
		req.Header.Set("If-None-Match", etag)
	}
	if strings.TrimSpace(lastModified) != "" {
		req.Header.Set("If-Modified-Since", lastModified)
	}
}

func cloneExtractResult(in ExtractResult) ExtractResult {
	out := in
	out.DiscoveredURLs = slices.Clone(in.DiscoveredURLs)
	out.Page.H1s = slices.Clone(in.Page.H1s)
	out.Page.JSONLDTypes = slices.Clone(in.Page.JSONLDTypes)
	out.Page.JSONLDErrors = slices.Clone(in.Page.JSONLDErrors)
	if in.Page.OpenGraph != nil {
		out.Page.OpenGraph = maps.Clone(in.Page.OpenGraph)
	}
	if len(in.Page.JSONLDEntities) > 0 {
		entities := make([]JSONLDEntity, len(in.Page.JSONLDEntities))
		for i, ent := range in.Page.JSONLDEntities {
			entCopy := ent
			entCopy.Types = slices.Clone(ent.Types)
			entCopy.Founders = slices.Clone(ent.Founders)
			entCopy.SameAs = slices.Clone(ent.SameAs)
			entities[i] = entCopy
		}
		out.Page.JSONLDEntities = entities
	}
	return out
}

func evictOldestPages(m map[string]cachedPageEntry, count int) {
	if count <= 0 || len(m) == 0 {
		return
	}
	type item struct {
		key string
		at  time.Time
	}
	items := make([]item, 0, len(m))
	for k, v := range m {
		items = append(items, item{key: k, at: v.cachedAt})
	}
	slices.SortFunc(items, func(a, b item) int {
		return a.at.Compare(b.at)
	})
	limit := min(count, len(items))
	for i := 0; i < limit; i++ {
		delete(m, items[i].key)
	}
}

func evictOldestMeta(m map[string]cachedMetaEntry, count int) {
	if count <= 0 || len(m) == 0 {
		return
	}
	type item struct {
		key string
		at  time.Time
	}
	items := make([]item, 0, len(m))
	for k, v := range m {
		items = append(items, item{key: k, at: v.cachedAt})
	}
	slices.SortFunc(items, func(a, b item) int {
		return a.at.Compare(b.at)
	})
	limit := min(count, len(items))
	for i := 0; i < limit; i++ {
		delete(m, items[i].key)
	}
}
