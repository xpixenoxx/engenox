// internal/connector/ga4.go — Google Analytics Data API v1beta connector.
package connector

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

type GA4Connector struct {
	cfg Config
}

func NewGA4Connector(cfg Config) *GA4Connector {
	if cfg.RateLimit.QPS == 0 {
		cfg.RateLimit = DefaultRateLimitConfig()
	}
	return &GA4Connector{cfg: cfg}
}

func (g *GA4Connector) Type() ConnectorType        { return TypeGA4 }
func (g *GA4Connector) RateLimit() RateLimitConfig { return g.cfg.RateLimit }
func (g *GA4Connector) HealthCheck(ctx context.Context) error {
	return nil
}

type ga4RunReportRequest struct {
	DateRanges []struct {
		StartDate string `json:"startDate"`
		EndDate   string `json:"endDate"`
	} `json:"dateRanges"`
	Dimensions []struct {
		Name string `json:"name"`
	} `json:"dimensions"`
	Metrics []struct {
		Name string `json:"name"`
	} `json:"metrics"`
	Limit int `json:"limit"`
}

type ga4RunReportResponse struct {
	Rows []struct {
		DimensionValues []struct {
			Value string `json:"value"`
		} `json:"dimensionValues"`
		MetricValues []struct {
			Value string `json:"value"`
		} `json:"metricValues"`
	} `json:"rows"`
}

func isAIReferralSource(source string) bool {
	lower := strings.ToLower(strings.TrimSpace(source))
	for _, token := range []string{"chatgpt", "openai", "perplexity", "gemini", "claude", "anthropic", "grok", "x.ai"} {
		if strings.Contains(lower, token) {
			return true
		}
	}
	return false
}

func (g *GA4Connector) Fetch(ctx context.Context, req Request) (Response, error) {
	propertyID := firstNonEmpty(req.Filters["property_id"], g.cfg.PropertyID, os.Getenv("GA4_PROPERTY_ID"))
	propertyID = strings.TrimPrefix(strings.TrimSpace(propertyID), "properties/")
	token := firstNonEmpty(req.Filters["access_token"], g.cfg.AccessToken, g.cfg.APIKey, os.Getenv("GA4_ACCESS_TOKEN"))
	if propertyID == "" || token == "" {
		return notConfiguredResponse(
			TypeGA4,
			"Configure GA4 property ID and OAuth access token to pull live session and AI referral metrics.",
		), nil
	}

	baseURL := firstNonEmpty(req.Filters["base_url"], g.cfg.BaseURL, os.Getenv("GA4_API_BASE_URL"), "https://analyticsdata.googleapis.com")
	baseURL = strings.TrimRight(baseURL, "/")
	if g.cfg.HTTPClient == nil && IsDisallowedHost(baseURL) {
		return Response{Connector: TypeGA4, Error: "disallowed GA4 API host", FetchedAt: time.Now().UTC()}, fmt.Errorf("disallowed GA4 API host")
	}

	startDate := "28daysAgo"
	endDate := "today"
	if !req.DateRange.Start.IsZero() && !req.DateRange.End.IsZero() {
		startDate = req.DateRange.Start.UTC().Format("2006-01-02")
		endDate = req.DateRange.End.UTC().Format("2006-01-02")
	}

	reportReq := ga4RunReportRequest{
		DateRanges: []struct {
			StartDate string `json:"startDate"`
			EndDate   string `json:"endDate"`
		}{{StartDate: startDate, EndDate: endDate}},
		Dimensions: []struct {
			Name string `json:"name"`
		}{{Name: "sessionSource"}},
		Metrics: []struct {
			Name string `json:"name"`
		}{
			{Name: "sessions"},
			{Name: "totalUsers"},
			{Name: "conversions"},
			{Name: "totalRevenue"},
		},
		Limit: 50,
	}

	payload, err := json.Marshal(reportReq)
	if err != nil {
		return Response{Connector: TypeGA4, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}

	endpoint := fmt.Sprintf("%s/v1beta/properties/%s:runReport", baseURL, propertyID)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return Response{Connector: TypeGA4, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", "application/json")

	client := defaultHTTPClient(g.cfg)
	resp, err := client.Do(httpReq)
	if err != nil {
		return Response{Connector: TypeGA4, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg := fmt.Sprintf("GA4 API returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
		return Response{Connector: TypeGA4, Error: errMsg, FetchedAt: time.Now().UTC()}, fmt.Errorf("%s", errMsg)
	}

	var parsed ga4RunReportResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return Response{Connector: TypeGA4, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}

	var totalSessions, totalUsers, totalConversions, aiSessions int64
	var totalRevenue float64
	sources := make([]map[string]any, 0, len(parsed.Rows))

	for _, row := range parsed.Rows {
		source := "(direct)"
		if len(row.DimensionValues) > 0 && strings.TrimSpace(row.DimensionValues[0].Value) != "" {
			source = row.DimensionValues[0].Value
		}
		var sessions, users, conversions int64
		var revenue float64
		if len(row.MetricValues) > 0 {
			sessions, _ = strconv.ParseInt(row.MetricValues[0].Value, 10, 64)
		}
		if len(row.MetricValues) > 1 {
			users, _ = strconv.ParseInt(row.MetricValues[1].Value, 10, 64)
		}
		if len(row.MetricValues) > 2 {
			conversions, _ = strconv.ParseInt(row.MetricValues[2].Value, 10, 64)
		}
		if len(row.MetricValues) > 3 {
			revenue, _ = strconv.ParseFloat(row.MetricValues[3].Value, 64)
		}

		totalSessions += sessions
		totalUsers += users
		totalConversions += conversions
		totalRevenue += revenue
		if isAIReferralSource(source) {
			aiSessions += sessions
		}

		sources = append(sources, map[string]any{
			"source":      source,
			"sessions":    sessions,
			"users":       users,
			"conversions": conversions,
			"revenue":     revenue,
			"ai_referral": isAIReferralSource(source),
		})
	}

	return Response{
		Connector: TypeGA4,
		Data: map[string]any{
			"configured":           true,
			"source":               "google_analytics_data_api",
			"property_id":          propertyID,
			"sessions":             totalSessions,
			"users":                totalUsers,
			"conversions":          totalConversions,
			"revenue":              totalRevenue,
			"ai_referral_sessions": aiSessions,
			"sources":              sources,
		},
		FetchedAt:  time.Now().UTC(),
		ItemsCount: len(parsed.Rows),
	}, nil
}
