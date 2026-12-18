// internal/connector/gsc.go — Google Search Console Search Analytics API v3 connector.
package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

type GSCConnector struct {
	cfg Config
}

func NewGSCConnector(cfg Config) *GSCConnector {
	if cfg.RateLimit.QPS == 0 {
		cfg.RateLimit = DefaultRateLimitConfig()
	}
	return &GSCConnector{cfg: cfg}
}

func (g *GSCConnector) Type() ConnectorType        { return TypeGSC }
func (g *GSCConnector) RateLimit() RateLimitConfig { return g.cfg.RateLimit }
func (g *GSCConnector) HealthCheck(ctx context.Context) error {
	return nil
}

type gscQueryRequest struct {
	StartDate  string   `json:"startDate"`
	EndDate    string   `json:"endDate"`
	Dimensions []string `json:"dimensions"`
	RowLimit   int      `json:"rowLimit"`
}

type gscAPIResponse struct {
	Rows []struct {
		Keys        []string `json:"keys"`
		Clicks      float64  `json:"clicks"`
		Impressions float64  `json:"impressions"`
		CTR         float64  `json:"ctr"`
		Position    float64  `json:"position"`
	} `json:"rows"`
}

func (g *GSCConnector) Fetch(ctx context.Context, req Request) (Response, error) {
	siteURL := firstNonEmpty(req.Filters["site_url"], g.cfg.SiteURL, os.Getenv("GSC_SITE_URL"))
	token := firstNonEmpty(req.Filters["access_token"], g.cfg.AccessToken, g.cfg.APIKey, os.Getenv("GSC_ACCESS_TOKEN"))
	if siteURL == "" || token == "" {
		return notConfiguredResponse(
			TypeGSC,
			"Configure Google Search Console site URL and OAuth access token to fetch live search analytics.",
		), nil
	}

	baseURL := firstNonEmpty(req.Filters["base_url"], g.cfg.BaseURL, os.Getenv("GSC_API_BASE_URL"), "https://www.googleapis.com")
	baseURL = strings.TrimRight(baseURL, "/")
	if g.cfg.HTTPClient == nil && IsDisallowedHost(baseURL) {
		return Response{Connector: TypeGSC, Error: "disallowed GSC API host", FetchedAt: time.Now().UTC()}, fmt.Errorf("disallowed GSC API host")
	}

	end := req.DateRange.End
	if end.IsZero() {
		end = time.Now().UTC()
	}
	start := req.DateRange.Start
	if start.IsZero() {
		start = end.AddDate(0, 0, -28)
	}

	payload, err := json.Marshal(gscQueryRequest{
		StartDate:  start.UTC().Format("2006-01-02"),
		EndDate:    end.UTC().Format("2006-01-02"),
		Dimensions: []string{"query"},
		RowLimit:   25,
	})
	if err != nil {
		return Response{Connector: TypeGSC, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}

	endpoint := fmt.Sprintf("%s/webmasters/v3/sites/%s/searchAnalytics/query", baseURL, url.PathEscape(siteURL))
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return Response{Connector: TypeGSC, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")

	client := defaultHTTPClient(g.cfg)
	resp, err := client.Do(httpReq)
	if err != nil {
		return Response{Connector: TypeGSC, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg := fmt.Sprintf("GSC API returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		return Response{Connector: TypeGSC, Error: errMsg, FetchedAt: time.Now().UTC()}, fmt.Errorf("%s", errMsg)
	}

	var parsed gscAPIResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return Response{Connector: TypeGSC, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}

	var totalClicks, totalImpressions, weightedPos float64
	topQueries := make([]map[string]any, 0, len(parsed.Rows))
	for _, r := range parsed.Rows {
		totalClicks += r.Clicks
		totalImpressions += r.Impressions
		weightedPos += r.Position * maxFloat(r.Impressions, 1)
		query := ""
		if len(r.Keys) > 0 {
			query = r.Keys[0]
		}
		topQueries = append(topQueries, map[string]any{
			"query":       query,
			"clicks":      r.Clicks,
			"impressions": r.Impressions,
			"ctr":         r.CTR,
			"position":    r.Position,
		})
	}

	avgCTR := 0.0
	avgPos := 0.0
	if totalImpressions > 0 {
		avgCTR = totalClicks / totalImpressions
		avgPos = weightedPos / totalImpressions
	} else if len(parsed.Rows) > 0 {
		avgPos = weightedPos / float64(len(parsed.Rows))
	}

	return Response{
		Connector: TypeGSC,
		Data: map[string]any{
			"configured":   true,
			"source":       "google_search_console_api",
			"site_url":     siteURL,
			"start_date":   start.UTC().Format("2006-01-02"),
			"end_date":     end.UTC().Format("2006-01-02"),
			"clicks":       int64(totalClicks),
			"impressions":  int64(totalImpressions),
			"ctr":          avgCTR,
			"avg_position": avgPos,
			"top_queries":  topQueries,
		},
		FetchedAt:  time.Now().UTC(),
		ItemsCount: len(parsed.Rows),
	}, nil
}

func maxFloat(a, b float64) float64 {
	if a > b {
		return a
	}
	return b
}
