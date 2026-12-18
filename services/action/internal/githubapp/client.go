// githubapp/client.go — GitHub App authenticated client (M3).
//
// The Action layer holds the GitHub-App token (per-tenant install credential, in Vault).
// Decision layer + LLM seams hold NO commit credential (15 §5e).
//
// M3-thin: single repo, app installation. Thickening: per-tenant installations.
// Cites: 15 §5e, 09 §6, ADR-0007 #4 (gate mechanism NOT thinned).

package githubapp

import (
	"context"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/bradleyfalzon/ghinstallation/v2"
	"github.com/google/go-github/v62/github"
)

type Config struct {
	AppID          int64
	PrivateKey     string
	InstallationID int64
}

// NewTokenClient builds a GitHub client authenticated with a Personal Access Token / OAuth token.
func NewTokenClient(token string) *github.Client {
	return github.NewClient(nil).WithAuthToken(strings.TrimSpace(token))
}

func NewClient(ctx context.Context) (*github.Client, error) {
	appID := strings.TrimSpace(os.Getenv("GITHUB_APP_ID"))
	privateKey := strings.TrimSpace(os.Getenv("GITHUB_APP_PRIVATE_KEY"))
	installationID := strings.TrimSpace(os.Getenv("GITHUB_APP_INSTALLATION_ID"))

	if appID == "" || privateKey == "" || installationID == "" {
		if pat := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); pat != "" {
			return NewTokenClient(pat), nil
		}
		if pat := strings.TrimSpace(os.Getenv("GITHUB_PAT")); pat != "" {
			return NewTokenClient(pat), nil
		}
		// M3-thin: return unauthenticated client for local dev when no credentials exist.
		return github.NewClient(nil), nil
	}

	var appIDInt int64
	fmt.Sscanf(appID, "%d", &appIDInt)

	var installIDInt int64
	fmt.Sscanf(installationID, "%d", &installIDInt)

	return NewClientFromConfig(Config{
		AppID:          appIDInt,
		PrivateKey:     privateKey,
		InstallationID: installIDInt,
	})
}

func NewClientFromConfig(cfg Config) (*github.Client, error) {
	normalizedPEM := strings.ReplaceAll(strings.TrimSpace(cfg.PrivateKey), "\\n", "\n")

	// Parse private key (PKCS#1 or PKCS#8)
	block, _ := pem.Decode([]byte(normalizedPEM))
	if block == nil {
		return nil, fmt.Errorf("failed to parse PEM block containing private key")
	}

	var parsedKey *rsa.PrivateKey
	var err error
	if block.Type == "RSA PRIVATE KEY" {
		parsedKey, err = x509.ParsePKCS1PrivateKey(block.Bytes)
	} else if block.Type == "PRIVATE KEY" {
		key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("failed to parse PKCS8 private key: %w", err)
		}
		var ok bool
		parsedKey, ok = key.(*rsa.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("parsed key is not RSA private key")
		}
	} else {
		return nil, fmt.Errorf("unsupported private key type: %s", block.Type)
	}
	if err != nil {
		return nil, fmt.Errorf("failed to parse private key: %w", err)
	}

	_ = parsedKey // used for validation; ghinstallation parses PEM internally

	// ghinstallation v2 requires PEM-encoded private key bytes (not block.Bytes raw DER)
	itr, err := ghinstallation.New(
		http.DefaultTransport,
		cfg.AppID,
		cfg.InstallationID,
		[]byte(normalizedPEM),
	)
	if err != nil {
		return nil, fmt.Errorf("ghinstallation init failed: %w", err)
	}

	client := github.NewClient(&http.Client{Transport: itr})
	return client, nil
}

// VerifyRepoAccess checks repository visibility, push permission, and base branch ref via the GitHub API.
func VerifyRepoAccess(ctx context.Context, client *github.Client, owner, repo, baseBranch string) (resolvedBranch string, repoHTMLURL string, canPush bool, err error) {
	if client == nil {
		return "", "", false, fmt.Errorf("github client is nil")
	}
	repository, _, err := client.Repositories.Get(ctx, owner, repo)
	if err != nil {
		return "", "", false, fmt.Errorf("github repository lookup failed for %s/%s: %w", owner, repo, err)
	}
	perms := repository.GetPermissions()
	canPush = perms["push"] || perms["admin"]

	branch := strings.TrimSpace(baseBranch)
	if branch == "" {
		branch = repository.GetDefaultBranch()
	}
	if branch == "" {
		branch = "main"
	}

	if _, _, err := client.Git.GetRef(ctx, owner, repo, "refs/heads/"+branch); err != nil {
		return "", "", canPush, fmt.Errorf("base branch %q not found on %s/%s: %w", branch, owner, repo, err)
	}
	return branch, repository.GetHTMLURL(), canPush, nil
}

// RepoSummary describes an accessible repository discovered via GitHub App or OAuth.
type RepoSummary struct {
	FullName      string `json:"fullName"`
	DefaultBranch string `json:"defaultBranch"`
	HTMLURL       string `json:"htmlUrl"`
	CanPush       bool   `json:"canPush"`
}

// ExchangeOAuthCode exchanges a GitHub OAuth authorization code for a user access token.
func ExchangeOAuthCode(ctx context.Context, clientID, clientSecret, code, redirectURI, tokenEndpoint string) (string, error) {
	if strings.TrimSpace(clientID) == "" || strings.TrimSpace(clientSecret) == "" {
		return "", fmt.Errorf("GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET must be set")
	}
	if strings.TrimSpace(code) == "" {
		return "", fmt.Errorf("authorization code is required")
	}
	endpoint := strings.TrimSpace(tokenEndpoint)
	if endpoint == "" {
		endpoint = "https://github.com/login/oauth/access_token"
	}

	form := url.Values{}
	form.Set("client_id", strings.TrimSpace(clientID))
	form.Set("client_secret", strings.TrimSpace(clientSecret))
	form.Set("code", strings.TrimSpace(code))
	if strings.TrimSpace(redirectURI) != "" {
		form.Set("redirect_uri", strings.TrimSpace(redirectURI))
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	httpClient := &http.Client{Timeout: 12 * time.Second}
	resp, err := httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("github oauth exchange request failed: %w", err)
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("github oauth exchange failed (HTTP %d): %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var parsed struct {
		AccessToken      string `json:"access_token"`
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", fmt.Errorf("decode github oauth response: %w", err)
	}
	if parsed.Error != "" {
		msg := parsed.ErrorDescription
		if msg == "" {
			msg = parsed.Error
		}
		return "", fmt.Errorf("github oauth error: %s", msg)
	}
	if strings.TrimSpace(parsed.AccessToken) == "" {
		return "", fmt.Errorf("github oauth response missing access_token")
	}
	return strings.TrimSpace(parsed.AccessToken), nil
}

// ListAccessibleRepos discovers repositories accessible to the GitHub App installation or OAuth user.
func ListAccessibleRepos(ctx context.Context, client *github.Client, isInstallation bool) ([]RepoSummary, error) {
	if client == nil {
		return nil, fmt.Errorf("github client is nil")
	}

	var repos []*github.Repository
	if isInstallation {
		res, _, err := client.Apps.ListRepos(ctx, &github.ListOptions{PerPage: 30})
		if err != nil {
			return nil, fmt.Errorf("list installation repositories: %w", err)
		}
		if res != nil {
			repos = res.Repositories
		}
	} else {
		res, _, err := client.Repositories.ListByAuthenticatedUser(ctx, &github.RepositoryListByAuthenticatedUserOptions{
			Sort:        "updated",
			ListOptions: github.ListOptions{PerPage: 30},
		})
		if err != nil {
			return nil, fmt.Errorf("list user repositories: %w", err)
		}
		repos = res
	}

	out := make([]RepoSummary, 0, len(repos))
	for _, r := range repos {
		if r == nil || r.GetFullName() == "" {
			continue
		}
		perms := r.GetPermissions()
		canPush := perms["push"] || perms["admin"] || isInstallation
		branch := r.GetDefaultBranch()
		if branch == "" {
			branch = "main"
		}
		out = append(out, RepoSummary{
			FullName:      r.GetFullName(),
			DefaultBranch: branch,
			HTMLURL:       r.GetHTMLURL(),
			CanPush:       canPush,
		})
	}
	return out, nil
}