// internal/connector/cms.go — WordPress, Contentful, Sanity, and Generic CMS content connector.
package connector

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

type CMSConnector struct {
	cfg Config
}

func NewCMSConnector(cfg Config) *CMSConnector {
	if cfg.RateLimit.QPS == 0 {
		cfg.RateLimit = DefaultRateLimitConfig()
	}
	return &CMSConnector{cfg: cfg}
}

func (c *CMSConnector) Type() ConnectorType        { return TypeCMS }
func (c *CMSConnector) RateLimit() RateLimitConfig { return c.cfg.RateLimit }
func (c *CMSConnector) HealthCheck(ctx context.Context) error {
	return nil
}

func (c *CMSConnector) Fetch(ctx context.Context, req Request) (Response, error) {
	baseURL := firstNonEmpty(req.Filters["base_url"], c.cfg.BaseURL, os.Getenv("CMS_BASE_URL"))
	provider := strings.ToLower(firstNonEmpty(req.Filters["provider"], c.cfg.Provider, os.Getenv("CMS_PROVIDER")))
	token := firstNonEmpty(req.Filters["access_token"], c.cfg.AccessToken, c.cfg.APIKey, os.Getenv("CMS_ACCESS_TOKEN"))
	spaceID := firstNonEmpty(req.Filters["space_id"], c.cfg.SpaceID, os.Getenv("CMS_SPACE_ID"))
	envName := firstNonEmpty(req.Filters["environment"], c.cfg.Environment, "master")
	dataset := firstNonEmpty(req.Filters["dataset"], c.cfg.Dataset, "production")

	if baseURL == "" && provider != "contentful" {
		return notConfiguredResponse(
			TypeCMS,
			"Configure a WordPress, Contentful, Sanity, or JSON/Sitemap CMS endpoint to sync live content inventory.",
		), nil
	}
	if provider == "" {
		if strings.Contains(strings.ToLower(baseURL), "wp-json") {
			provider = "wordpress"
		} else {
			provider = "generic"
		}
	}

	var endpoint string
	switch provider {
	case "wordpress":
		clean := strings.TrimRight(baseURL, "/")
		if strings.Contains(strings.ToLower(clean), "/wp-json/") {
			endpoint = clean
		} else {
			endpoint = clean + "/wp-json/wp/v2/posts?per_page=20&_fields=id,slug,link,modified_gmt,title"
		}
	case "contentful":
		if spaceID == "" {
			return Response{Connector: TypeCMS, Error: "contentful requires space_id", FetchedAt: time.Now().UTC()}, fmt.Errorf("contentful requires space_id")
		}
		clean := firstNonEmpty(strings.TrimRight(baseURL, "/"), "https://cdn.contentful.com")
		endpoint = fmt.Sprintf("%s/spaces/%s/environments/%s/entries?limit=25", clean, url.PathEscape(spaceID), url.PathEscape(envName))
	case "sanity":
		clean := strings.TrimRight(baseURL, "/")
		groq := url.QueryEscape(`*[_type in ["post","page"]][0...25]{_id,title,slug,_updatedAt}`)
		endpoint = fmt.Sprintf("%s/v2021-10-21/data/query/%s?query=%s", clean, url.PathEscape(dataset), groq)
	default:
		provider = "generic"
		endpoint = strings.TrimSpace(baseURL)
	}

	if c.cfg.HTTPClient == nil && IsDisallowedHost(endpoint) {
		return Response{Connector: TypeCMS, Error: "disallowed CMS URL host", FetchedAt: time.Now().UTC()}, fmt.Errorf("disallowed CMS URL host")
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return Response{Connector: TypeCMS, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}
	httpReq.Header.Set("User-Agent", "Engenox-Perception/1.0")
	if token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+token)
	}

	client := defaultHTTPClient(c.cfg)
	resp, err := client.Do(httpReq)
	if err != nil {
		return Response{Connector: TypeCMS, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg := fmt.Sprintf("CMS endpoint returned HTTP %d", resp.StatusCode)
		return Response{Connector: TypeCMS, Error: errMsg, FetchedAt: time.Now().UTC()}, fmt.Errorf("%s", errMsg)
	}

	items, err := parseCMSItems(provider, body)
	if err != nil {
		return Response{Connector: TypeCMS, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}

	return Response{
		Connector: TypeCMS,
		Data: map[string]any{
			"configured":      true,
			"provider":        provider,
			"source_url":      endpoint,
			"pages_published": len(items),
			"items":           items,
		},
		FetchedAt:  time.Now().UTC(),
		ItemsCount: len(items),
	}, nil
}

func parseCMSItems(provider string, body []byte) ([]map[string]any, error) {
	trimmed := strings.TrimSpace(string(body))
	if strings.HasPrefix(trimmed, "<") && (strings.Contains(trimmed, "<urlset") || strings.Contains(trimmed, "<loc>")) {
		return parseSitemapItems(body)
	}

	switch provider {
	case "wordpress":
		var posts []struct {
			ID          any    `json:"id"`
			Slug        string `json:"slug"`
			Link        string `json:"link"`
			ModifiedGMT string `json:"modified_gmt"`
			Title       any    `json:"title"`
		}
		if err := json.Unmarshal(body, &posts); err == nil {
			out := make([]map[string]any, 0, min(len(posts), 25))
			for _, p := range posts {
				if len(out) >= 25 {
					break
				}
				title := p.Slug
				switch t := p.Title.(type) {
				case string:
					title = t
				case map[string]any:
					if rendered, ok := t["rendered"].(string); ok && rendered != "" {
						title = rendered
					}
				}
				out = append(out, map[string]any{
					"id":         fmt.Sprint(p.ID),
					"title":      title,
					"url":        p.Link,
					"updated_at": p.ModifiedGMT,
				})
			}
			return out, nil
		}
	case "contentful":
		var cf struct {
			Items []struct {
				Sys struct {
					ID        string `json:"id"`
					UpdatedAt string `json:"updatedAt"`
				} `json:"sys"`
				Fields map[string]any `json:"fields"`
			} `json:"items"`
		}
		if err := json.Unmarshal(body, &cf); err != nil {
			return nil, err
		}
		out := make([]map[string]any, 0, min(len(cf.Items), 25))
		for _, item := range cf.Items {
			if len(out) >= 25 {
				break
			}
			title := firstStringField(item.Fields, "title", "name", "slug", "headline")
			slug := firstStringField(item.Fields, "slug", "url")
			out = append(out, map[string]any{
				"id":         item.Sys.ID,
				"title":      firstNonEmpty(title, item.Sys.ID),
				"url":        slug,
				"updated_at": item.Sys.UpdatedAt,
			})
		}
		return out, nil
	case "sanity":
		var sn struct {
			Result []map[string]any `json:"result"`
		}
		if err := json.Unmarshal(body, &sn); err != nil {
			return nil, err
		}
		return normalizeGenericCMSObjects(sn.Result), nil
	}

	var arr []map[string]any
	if err := json.Unmarshal(body, &arr); err == nil {
		return normalizeGenericCMSObjects(arr), nil
	}

	var wrapper map[string]any
	if err := json.Unmarshal(body, &wrapper); err != nil {
		return nil, fmt.Errorf("invalid CMS JSON/XML response: %w", err)
	}
	for _, key := range []string{"items", "data", "posts", "entries", "result"} {
		if rawSlice, ok := wrapper[key].([]any); ok {
			objs := make([]map[string]any, 0, len(rawSlice))
			for _, elem := range rawSlice {
				if m, ok := elem.(map[string]any); ok {
					objs = append(objs, m)
				}
			}
			return normalizeGenericCMSObjects(objs), nil
		}
	}
	return []map[string]any{}, nil
}

func normalizeGenericCMSObjects(objs []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, min(len(objs), 25))
	for i, obj := range objs {
		if len(out) >= 25 {
			break
		}
		id := firstStringField(obj, "id", "_id", "slug")
		if id == "" {
			id = fmt.Sprintf("item-%d", i+1)
		}
		title := firstStringField(obj, "title", "name", "headline", "slug")
		itemURL := firstStringField(obj, "url", "link", "href")
		updated := firstStringField(obj, "updated_at", "_updatedAt", "modified_gmt", "updatedAt")
		out = append(out, map[string]any{
			"id":         id,
			"title":      firstNonEmpty(title, id),
			"url":        itemURL,
			"updated_at": updated,
		})
	}
	return out
}

func parseSitemapItems(body []byte) ([]map[string]any, error) {
	var doc struct {
		URLs []struct {
			Loc     string `xml:"loc"`
			LastMod string `xml:"lastmod"`
		} `xml:"url"`
	}
	if err := xml.Unmarshal(body, &doc); err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, min(len(doc.URLs), 25))
	for i, u := range doc.URLs {
		if len(out) >= 25 {
			break
		}
		out = append(out, map[string]any{
			"id":         fmt.Sprintf("sitemap-%d", i+1),
			"title":      u.Loc,
			"url":        u.Loc,
			"updated_at": u.LastMod,
		})
	}
	return out, nil
}

func firstStringField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return s
			}
		}
	}
	return ""
}
