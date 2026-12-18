// server/github_store.go — Sanitized per-tenant GitHub App / OAuth connection persistence.
//
// Stores non-secret connection metadata (`githubRepo`, `baseBranch`, `authMode`,
// `installationId`, `appSlug`, `tokenMasked`, `repoUrl`, `connectedAt`, `verified`) in
// Postgres `public.tenant_github_connections` with RLS (`WithTenantTx`) when pgPool is
// configured, or atomic local JSON otherwise. Never writes raw PAT or OAuth tokens to Postgres/disk.

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	engkg "github.com/engenox/kg"
	"github.com/engenox/services/action/internal/githubapp"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// GitHubConnectionPersistence stores sanitized per-tenant GitHub connection metadata.
type GitHubConnectionPersistence interface {
	Save(ctx context.Context, conn *TenantGitHubConnection) error
	Get(ctx context.Context, tenantID string) (*TenantGitHubConnection, error)
	Delete(ctx context.Context, tenantID string) error
	LoadAll(ctx context.Context) ([]*TenantGitHubConnection, error)
}

func hydrateInstallationClient(conn *TenantGitHubConnection) {
	if conn == nil || conn.AuthMode != "github-app-installation" || conn.InstallationID <= 0 {
		return
	}
	rawAppID := strings.TrimSpace(os.Getenv("GITHUB_APP_ID"))
	rawKey := strings.TrimSpace(os.Getenv("GITHUB_APP_PRIVATE_KEY"))
	if rawAppID == "" || rawKey == "" {
		return
	}
	appID, err := strconv.ParseInt(rawAppID, 10, 64)
	if err != nil || appID <= 0 {
		return
	}
	client, err := githubapp.NewClientFromConfig(githubapp.Config{
		AppID:          appID,
		PrivateKey:     rawKey,
		InstallationID: conn.InstallationID,
	})
	if err == nil && client != nil {
		conn.client = client
	}
}

// PostgresGitHubConnectionPersistence stores sanitized connections in RLS-scoped `public.tenant_github_connections`.
type PostgresGitHubConnectionPersistence struct {
	pool *pgxpool.Pool
}

// NewPostgresGitHubConnectionPersistence creates a Postgres-backed GitHub connection store.
func NewPostgresGitHubConnectionPersistence(pool *pgxpool.Pool) *PostgresGitHubConnectionPersistence {
	return &PostgresGitHubConnectionPersistence{pool: pool}
}

func (p *PostgresGitHubConnectionPersistence) Save(ctx context.Context, conn *TenantGitHubConnection) error {
	if p.pool == nil || conn == nil || strings.TrimSpace(conn.TenantID) == "" {
		return nil
	}
	sanitized := cloneGitHubConn(conn)
	raw, err := json.Marshal(sanitized)
	if err != nil {
		return err
	}
	return engkg.WithTenantTx(ctx, p.pool, conn.TenantID, func(tx pgx.Tx, tenantUUID string) error {
		_, execErr := tx.Exec(
			ctx,
			`INSERT INTO public.tenant_github_connections
			   (tenant_id, github_repo, base_branch, auth_mode, installation_id, payload, updated_at)
			 VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, now())
			 ON CONFLICT (tenant_id) DO UPDATE
			 SET github_repo = EXCLUDED.github_repo,
			     base_branch = EXCLUDED.base_branch,
			     auth_mode = EXCLUDED.auth_mode,
			     installation_id = EXCLUDED.installation_id,
			     payload = EXCLUDED.payload,
			     updated_at = now()`,
			tenantUUID,
			sanitized.GithubRepo,
			sanitized.BaseBranch,
			sanitized.AuthMode,
			sanitized.InstallationID,
			string(raw),
		)
		return execErr
	})
}

func (p *PostgresGitHubConnectionPersistence) Get(ctx context.Context, tenantID string) (*TenantGitHubConnection, error) {
	if p.pool == nil || strings.TrimSpace(tenantID) == "" {
		return nil, nil
	}
	var out *TenantGitHubConnection
	err := engkg.WithTenantTx(ctx, p.pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		var raw []byte
		qErr := tx.QueryRow(
			ctx,
			`SELECT payload FROM public.tenant_github_connections WHERE tenant_id = $1::uuid`,
			tenantUUID,
		).Scan(&raw)
		if qErr == pgx.ErrNoRows {
			return nil
		}
		if qErr != nil {
			return qErr
		}
		var rec TenantGitHubConnection
		if json.Unmarshal(raw, &rec) == nil {
			rec.TenantID = tenantID
			hydrateInstallationClient(&rec)
			out = &rec
		}
		return nil
	})
	return out, err
}

func (p *PostgresGitHubConnectionPersistence) Delete(ctx context.Context, tenantID string) error {
	if p.pool == nil || strings.TrimSpace(tenantID) == "" {
		return nil
	}
	return engkg.WithTenantTx(ctx, p.pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		_, execErr := tx.Exec(
			ctx,
			`DELETE FROM public.tenant_github_connections WHERE tenant_id = $1::uuid`,
			tenantUUID,
		)
		return execErr
	})
}

func (p *PostgresGitHubConnectionPersistence) LoadAll(_ context.Context) ([]*TenantGitHubConnection, error) {
	// RLS prevents cross-tenant scans without app.tenant_id; per-tenant reads happen on Get().
	return nil, nil
}

// FileGitHubConnectionPersistence provides atomic local JSON durability when DATABASE_URL is unset.
type FileGitHubConnectionPersistence struct {
	mu          sync.Mutex
	persistPath string
	items       map[string]*TenantGitHubConnection
}

// NewFileGitHubConnectionPersistence loads sanitized GitHub connection metadata from disk.
func NewFileGitHubConnectionPersistence(persistPath string) *FileGitHubConnectionPersistence {
	f := &FileGitHubConnectionPersistence{
		persistPath: strings.TrimSpace(persistPath),
		items:       make(map[string]*TenantGitHubConnection),
	}
	f.loadFromDisk()
	return f
}

func (f *FileGitHubConnectionPersistence) Save(_ context.Context, conn *TenantGitHubConnection) error {
	if conn == nil || strings.TrimSpace(conn.TenantID) == "" {
		return nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.items[conn.TenantID] = cloneGitHubConn(conn)
	return f.writeLocked()
}

func (f *FileGitHubConnectionPersistence) Get(_ context.Context, tenantID string) (*TenantGitHubConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if existing := f.items[tenantID]; existing != nil {
		cp := cloneGitHubConn(existing)
		hydrateInstallationClient(cp)
		return cp, nil
	}
	return nil, nil
}

func (f *FileGitHubConnectionPersistence) Delete(_ context.Context, tenantID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.items, tenantID)
	return f.writeLocked()
}

func (f *FileGitHubConnectionPersistence) LoadAll(_ context.Context) ([]*TenantGitHubConnection, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*TenantGitHubConnection, 0, len(f.items))
	for _, conn := range f.items {
		cp := cloneGitHubConn(conn)
		hydrateInstallationClient(cp)
		out = append(out, cp)
	}
	return out, nil
}

func (f *FileGitHubConnectionPersistence) loadFromDisk() {
	if f.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(f.persistPath)
	if err != nil || len(raw) == 0 {
		return
	}
	var list []*TenantGitHubConnection
	if json.Unmarshal(raw, &list) != nil {
		return
	}
	for _, conn := range list {
		if conn != nil && conn.TenantID != "" {
			f.items[conn.TenantID] = cloneGitHubConn(conn)
		}
	}
}

func (f *FileGitHubConnectionPersistence) writeLocked() error {
	if f.persistPath == "" {
		return nil
	}
	list := make([]*TenantGitHubConnection, 0, len(f.items))
	for _, conn := range f.items {
		if conn != nil {
			list = append(list, cloneGitHubConn(conn))
		}
	}
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	_ = os.MkdirAll(filepath.Dir(f.persistPath), 0o755)
	tmp := fmt.Sprintf("%s.tmp.%d", f.persistPath, time.Now().UnixNano())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, f.persistPath); err != nil {
		_ = os.WriteFile(f.persistPath, raw, 0o600)
		_ = os.Remove(tmp)
	}
	return nil
}
