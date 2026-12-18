// internal/connector/git.go — GitHub REST API v3 repository & PR telemetry connector.
package connector

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

type GitConnector struct {
	cfg Config
}

func NewGitConnector(cfg Config) *GitConnector {
	if cfg.RateLimit.QPS == 0 {
		cfg.RateLimit = DefaultRateLimitConfig()
	}
	return &GitConnector{cfg: cfg}
}

func (g *GitConnector) Type() ConnectorType        { return TypeGit }
func (g *GitConnector) RateLimit() RateLimitConfig { return g.cfg.RateLimit }
func (g *GitConnector) HealthCheck(ctx context.Context) error {
	return nil
}

type githubRepoMetadata struct {
	FullName      string `json:"full_name"`
	DefaultBranch string `json:"default_branch"`
	Stargazers    int    `json:"stargazers_count"`
	PushedAt      string `json:"pushed_at"`
	HTMLURL       string `json:"html_url"`
}

func (g *GitConnector) Fetch(ctx context.Context, req Request) (Response, error) {
	repo := firstNonEmpty(req.Filters["repo"], g.cfg.Repo, os.Getenv("GIT_REPO"))
	parts := strings.Split(strings.TrimSpace(repo), "/")
	if len(parts) != 2 || strings.TrimSpace(parts[0]) == "" || strings.TrimSpace(parts[1]) == "" {
		return notConfiguredResponse(
			TypeGit,
			"Configure a GitHub owner/repo to sync repository activity and open PR telemetry.",
		), nil
	}
	owner, name := strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1])
	cleanRepo := owner + "/" + name

	baseURL := firstNonEmpty(req.Filters["base_url"], g.cfg.BaseURL, os.Getenv("GITHUB_API_BASE_URL"), "https://api.github.com")
	baseURL = strings.TrimRight(baseURL, "/")
	if g.cfg.HTTPClient == nil && IsDisallowedHost(baseURL) {
		return Response{Connector: TypeGit, Error: "disallowed GitHub API host", FetchedAt: time.Now().UTC()}, fmt.Errorf("disallowed GitHub API host")
	}

	token := firstNonEmpty(req.Filters["access_token"], g.cfg.AccessToken, g.cfg.APIKey, os.Getenv("GITHUB_TOKEN"))
	client := defaultHTTPClient(g.cfg)

	repoMeta, err := fetchGitHubJSON[githubRepoMetadata](ctx, client, fmt.Sprintf("%s/repos/%s/%s", baseURL, owner, name), token)
	if err != nil {
		return Response{Connector: TypeGit, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}

	pulls, err := fetchGitHubJSON[[]map[string]any](ctx, client, fmt.Sprintf("%s/repos/%s/%s/pulls?state=open&per_page=30", baseURL, owner, name), token)
	if err != nil {
		return Response{Connector: TypeGit, Error: err.Error(), FetchedAt: time.Now().UTC()}, err
	}

	return Response{
		Connector: TypeGit,
		Data: map[string]any{
			"configured":     true,
			"source":         "github_rest_api",
			"repo":           firstNonEmpty(repoMeta.FullName, cleanRepo),
			"default_branch": repoMeta.DefaultBranch,
			"open_prs":       len(pulls),
			"stars":          repoMeta.Stargazers,
			"pushed_at":      repoMeta.PushedAt,
			"html_url":       repoMeta.HTMLURL,
		},
		FetchedAt:  time.Now().UTC(),
		ItemsCount: 1 + len(pulls),
	}, nil
}

func fetchGitHubJSON[T any](ctx context.Context, client *http.Client, endpoint, token string) (T, error) {
	var zero T
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return zero, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "Engenox-Perception/1.0")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		return zero, err
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return zero, fmt.Errorf("GitHub API returned HTTP %d", resp.StatusCode)
	}
	var out T
	if err := json.Unmarshal(body, &out); err != nil {
		return zero, err
	}
	return out, nil
}
