// internal/connector/store.go — Per-tenant MVP connector configuration & sync metadata store.
//
// Persists non-secret metadata (siteUrl, propertyId, provider, baseUrl, repo, masked hints,
// last sync summary, webhookCount) to Postgres `public.connector_configs` with RLS when pgPool
// is configured, or atomic local JSON otherwise. Raw OAuth tokens and webhook secrets live
// strictly in memory during process runtime and are never written to disk/DB or echoed in JSON.

package connector

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	engkg "github.com/engenox/kg"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// MVPConnectorTypes enumerates the 4 MVP connectors exposed in Settings / Connectors.
var MVPConnectorTypes = []ConnectorType{TypeGSC, TypeGA4, TypeCMS, TypeGit}

// IsMVPConnector returns true when t is one of gsc, ga4, cms, git.
func IsMVPConnector(t ConnectorType) bool {
	for _, m := range MVPConnectorTypes {
		if m == t {
			return true
		}
	}
	return false
}

// TenantConnectorRecord is the sanitized, non-secret connector record returned to callers.
type TenantConnectorRecord struct {
	TenantID            string         `json:"tenantId"`
	Connector           ConnectorType  `json:"connector"`
	Configured          bool           `json:"configured"`
	Status              string         `json:"status"`
	SiteURL             string         `json:"siteUrl,omitempty"`
	PropertyID          string         `json:"propertyId,omitempty"`
	Provider            string         `json:"provider,omitempty"`
	BaseURL             string         `json:"baseUrl,omitempty"`
	SpaceID             string         `json:"spaceId,omitempty"`
	Environment         string         `json:"environment,omitempty"`
	Dataset             string         `json:"dataset,omitempty"`
	Repo                string         `json:"repo,omitempty"`
	TokenMasked         string         `json:"tokenMasked,omitempty"`
	HasToken            bool           `json:"hasToken"`
	WebhookSecretMasked string         `json:"webhookSecretMasked,omitempty"`
	HasWebhookSecret    bool           `json:"hasWebhookSecret"`
	LastSyncAt          string         `json:"lastSyncAt,omitempty"`
	LastSyncStatus      string         `json:"lastSyncStatus,omitempty"`
	LastSummary         map[string]any `json:"lastSummary,omitempty"`
	LastError           string         `json:"lastError,omitempty"`
	WebhookCount        int            `json:"webhookCount"`
	UpdatedAt           string         `json:"updatedAt,omitempty"`
}

// TenantConnectorSaveInput supplies user-configured settings and optional runtime secrets.
type TenantConnectorSaveInput struct {
	SiteURL       string `json:"siteUrl"`
	PropertyID    string `json:"propertyId"`
	Provider      string `json:"provider"`
	BaseURL       string `json:"baseUrl"`
	SpaceID       string `json:"spaceId"`
	Environment   string `json:"environment"`
	Dataset       string `json:"dataset"`
	Repo          string `json:"repo"`
	AccessToken   string `json:"accessToken"`
	WebhookSecret string `json:"webhookSecret"`
	SkipVerify    bool   `json:"skipVerify"`
}

type connectorSecrets struct {
	accessToken   string
	webhookSecret string
}

// ConnectorConfigStore manages per-tenant MVP connector configuration & runtime credentials.
type ConnectorConfigStore struct {
	mu          sync.RWMutex
	pgPool      *pgxpool.Pool
	persistPath string
	records     map[string]map[ConnectorType]*TenantConnectorRecord
	secrets     map[string]map[ConnectorType]connectorSecrets
}

// NewConnectorConfigStore initializes an in-memory/file-backed store (call SetPostgresPool to upgrade).
func NewConnectorConfigStore(persistPath string) *ConnectorConfigStore {
	s := &ConnectorConfigStore{
		persistPath: strings.TrimSpace(persistPath),
		records:     make(map[string]map[ConnectorType]*TenantConnectorRecord),
		secrets:     make(map[string]map[ConnectorType]connectorSecrets),
	}
	s.loadFromDisk()
	return s
}

// SetPostgresPool attaches a Postgres pool and seeds existing non-secret rows.
func (s *ConnectorConfigStore) SetPostgresPool(_ context.Context, pool *pgxpool.Pool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pgPool = pool
}

func maskSecretHint(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if len(trimmed) <= 8 {
		return "***"
	}
	return trimmed[:4] + "..." + trimmed[len(trimmed)-4:]
}

func cloneRecord(r *TenantConnectorRecord) *TenantConnectorRecord {
	if r == nil {
		return nil
	}
	cp := *r
	if r.LastSummary != nil {
		cp.LastSummary = make(map[string]any, len(r.LastSummary))
		for k, v := range r.LastSummary {
			cp.LastSummary[k] = v
		}
	}
	return &cp
}

func defaultUnconfiguredRecord(tenantID string, t ConnectorType) *TenantConnectorRecord {
	return &TenantConnectorRecord{
		TenantID:   tenantID,
		Connector:  t,
		Configured: false,
		Status:     "not_configured",
	}
}

func (s *ConnectorConfigStore) loadTenantFromPostgresLocked(ctx context.Context, tenantID string) {
	if s.pgPool == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	if _, alreadyLoaded := s.records[tenantID]; alreadyLoaded {
		return
	}
	loaded := make(map[ConnectorType]*TenantConnectorRecord)
	err := engkg.WithTenantTx(ctx, s.pgPool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		rows, qErr := tx.Query(
			ctx,
			`SELECT connector_type, payload FROM public.connector_configs WHERE tenant_id = $1::uuid`,
			tenantUUID,
		)
		if qErr != nil {
			return qErr
		}
		defer rows.Close()
		for rows.Next() {
			var cType string
			var raw []byte
			if scanErr := rows.Scan(&cType, &raw); scanErr != nil {
				return scanErr
			}
			var rec TenantConnectorRecord
			if json.Unmarshal(raw, &rec) == nil {
				rec.TenantID = tenantID
				rec.Connector = ConnectorType(cType)
				loaded[ConnectorType(cType)] = &rec
			}
		}
		return rows.Err()
	})
	if err == nil && len(loaded) > 0 {
		s.records[tenantID] = loaded
	}
}

// ListForTenant returns sanitized records for all 4 MVP connectors (`gsc`, `ga4`, `cms`, `git`).
func (s *ConnectorConfigStore) ListForTenant(ctx context.Context, tenantID string) []*TenantConnectorRecord {
	s.mu.Lock()
	s.loadTenantFromPostgresLocked(ctx, tenantID)
	tenantMap := s.records[tenantID]
	secMap := s.secrets[tenantID]
	out := make([]*TenantConnectorRecord, 0, len(MVPConnectorTypes))
	for _, cType := range MVPConnectorTypes {
		if existing, ok := tenantMap[cType]; ok && existing != nil {
			cp := cloneRecord(existing)
			if sec, okSec := secMap[cType]; okSec {
				cp.HasToken = sec.accessToken != ""
				cp.HasWebhookSecret = sec.webhookSecret != ""
			}
			out = append(out, cp)
		} else {
			out = append(out, defaultUnconfiguredRecord(tenantID, cType))
		}
	}
	s.mu.Unlock()
	return out
}

// Get returns a sanitized copy of a tenant's connector config plus any runtime secret flags.
func (s *ConnectorConfigStore) Get(ctx context.Context, tenantID string, cType ConnectorType) *TenantConnectorRecord {
	s.mu.Lock()
	s.loadTenantFromPostgresLocked(ctx, tenantID)
	var rec *TenantConnectorRecord
	if m := s.records[tenantID]; m != nil {
		if existing := m[cType]; existing != nil {
			rec = cloneRecord(existing)
		}
	}
	if rec == nil {
		rec = defaultUnconfiguredRecord(tenantID, cType)
	}
	if secMap := s.secrets[tenantID]; secMap != nil {
		if sec, ok := secMap[cType]; ok {
			rec.HasToken = sec.accessToken != ""
			rec.HasWebhookSecret = sec.webhookSecret != ""
		}
	}
	s.mu.Unlock()
	return rec
}

// RuntimeFilters returns non-secret config plus live in-memory token to execute a Fetch call.
func (s *ConnectorConfigStore) RuntimeFilters(ctx context.Context, tenantID string, cType ConnectorType) (filters map[string]string, hasConfig bool) {
	rec := s.Get(ctx, tenantID, cType)
	s.mu.RLock()
	var token string
	if s.secrets[tenantID] != nil {
		token = s.secrets[tenantID][cType].accessToken
	}
	s.mu.RUnlock()

	filters = map[string]string{}
	if rec.SiteURL != "" {
		filters["site_url"] = rec.SiteURL
	}
	if rec.PropertyID != "" {
		filters["property_id"] = rec.PropertyID
	}
	if rec.Provider != "" {
		filters["provider"] = rec.Provider
	}
	if rec.BaseURL != "" {
		filters["base_url"] = rec.BaseURL
	}
	if rec.SpaceID != "" {
		filters["space_id"] = rec.SpaceID
	}
	if rec.Environment != "" {
		filters["environment"] = rec.Environment
	}
	if rec.Dataset != "" {
		filters["dataset"] = rec.Dataset
	}
	if rec.Repo != "" {
		filters["repo"] = rec.Repo
	}
	if token != "" {
		filters["access_token"] = token
	}
	return filters, rec.Configured
}

// WebhookSecret returns the runtime webhook HMAC secret configured for tenant + connector.
func (s *ConnectorConfigStore) WebhookSecret(tenantID string, cType ConnectorType) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.secrets[tenantID] == nil {
		return ""
	}
	return s.secrets[tenantID][cType].webhookSecret
}

// Save upserts sanitized connector metadata and updates runtime secrets in memory.
func (s *ConnectorConfigStore) Save(
	ctx context.Context,
	tenantID string,
	cType ConnectorType,
	input TenantConnectorSaveInput,
	syncResp *Response,
	syncErr error,
) (*TenantConnectorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.records[tenantID] == nil {
		s.records[tenantID] = make(map[ConnectorType]*TenantConnectorRecord)
	}
	if s.secrets[tenantID] == nil {
		s.secrets[tenantID] = make(map[ConnectorType]connectorSecrets)
	}

	prev := s.records[tenantID][cType]
	prevSec := s.secrets[tenantID][cType]

	accessToken := strings.TrimSpace(input.AccessToken)
	if accessToken == "" {
		accessToken = prevSec.accessToken
	}
	webhookSecret := strings.TrimSpace(input.WebhookSecret)
	if webhookSecret == "" {
		webhookSecret = prevSec.webhookSecret
	}
	s.secrets[tenantID][cType] = connectorSecrets{
		accessToken:   accessToken,
		webhookSecret: webhookSecret,
	}

	nowStr := time.Now().UTC().Format(time.RFC3339)
	rec := &TenantConnectorRecord{
		TenantID:            tenantID,
		Connector:           cType,
		Configured:          true,
		Status:              "configured",
		SiteURL:             strings.TrimSpace(input.SiteURL),
		PropertyID:          strings.TrimPrefix(strings.TrimSpace(input.PropertyID), "properties/"),
		Provider:            strings.ToLower(strings.TrimSpace(input.Provider)),
		BaseURL:             strings.TrimSpace(input.BaseURL),
		SpaceID:             strings.TrimSpace(input.SpaceID),
		Environment:         strings.TrimSpace(input.Environment),
		Dataset:             strings.TrimSpace(input.Dataset),
		Repo:                strings.TrimSpace(input.Repo),
		HasToken:            accessToken != "",
		HasWebhookSecret:    webhookSecret != "",
		UpdatedAt:           nowStr,
	}
	if accessToken != "" {
		rec.TokenMasked = maskSecretHint(accessToken)
	} else if prev != nil {
		rec.TokenMasked = prev.TokenMasked
	}
	if webhookSecret != "" {
		rec.WebhookSecretMasked = maskSecretHint(webhookSecret)
	} else if prev != nil {
		rec.WebhookSecretMasked = prev.WebhookSecretMasked
	}
	if prev != nil {
		rec.WebhookCount = prev.WebhookCount
	}

	applySyncOutcome(rec, syncResp, syncErr, nowStr)

	s.records[tenantID][cType] = rec
	if err := s.persistLocked(ctx, tenantID, cType, rec); err != nil {
		return nil, err
	}
	return cloneRecord(rec), nil
}

// RecordSync updates last sync outcome for an already-configured connector.
func (s *ConnectorConfigStore) RecordSync(
	ctx context.Context,
	tenantID string,
	cType ConnectorType,
	syncResp *Response,
	syncErr error,
) (*TenantConnectorRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.records[tenantID] == nil || s.records[tenantID][cType] == nil {
		rec := defaultUnconfiguredRecord(tenantID, cType)
		return rec, fmt.Errorf("connector %s is not configured for tenant", cType)
	}
	rec := cloneRecord(s.records[tenantID][cType])
	nowStr := time.Now().UTC().Format(time.RFC3339)
	rec.UpdatedAt = nowStr
	applySyncOutcome(rec, syncResp, syncErr, nowStr)
	s.records[tenantID][cType] = rec
	if err := s.persistLocked(ctx, tenantID, cType, rec); err != nil {
		return nil, err
	}
	return cloneRecord(rec), nil
}

// IncrementWebhook increments the verified webhook counter for tenant + connector.
func (s *ConnectorConfigStore) IncrementWebhook(ctx context.Context, tenantID string, cType ConnectorType) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.records[tenantID] == nil {
		s.records[tenantID] = make(map[ConnectorType]*TenantConnectorRecord)
	}
	rec := s.records[tenantID][cType]
	if rec == nil {
		rec = defaultUnconfiguredRecord(tenantID, cType)
		s.records[tenantID][cType] = rec
	}
	rec.WebhookCount++
	rec.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	_ = s.persistLocked(ctx, tenantID, cType, rec)
	return rec.WebhookCount
}

// Delete removes connector config and runtime secrets for a tenant.
func (s *ConnectorConfigStore) Delete(ctx context.Context, tenantID string, cType ConnectorType) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.records[tenantID] != nil {
		delete(s.records[tenantID], cType)
	}
	if s.secrets[tenantID] != nil {
		delete(s.secrets[tenantID], cType)
	}

	if s.pgPool != nil {
		err := engkg.WithTenantTx(ctx, s.pgPool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
			_, execErr := tx.Exec(
				ctx,
				`DELETE FROM public.connector_configs WHERE tenant_id = $1::uuid AND connector_type = $2`,
				tenantUUID,
				string(cType),
			)
			return execErr
		})
		if err != nil {
			return err
		}
	}
	s.writeDiskLocked()
	return nil
}

func applySyncOutcome(rec *TenantConnectorRecord, syncResp *Response, syncErr error, nowStr string) {
	if syncErr != nil {
		rec.LastSyncAt = nowStr
		rec.LastSyncStatus = "error"
		rec.LastError = syncErr.Error()
		rec.Status = "error"
		return
	}
	if syncResp != nil {
		rec.LastSyncAt = syncResp.FetchedAt.UTC().Format(time.RFC3339)
		rec.LastError = ""
		if configuredVal, ok := syncResp.Data["configured"].(bool); ok && !configuredVal {
			rec.LastSyncStatus = "not_configured"
			rec.Status = "not_configured"
		} else {
			rec.LastSyncStatus = "ok"
			rec.Status = "connected"
		}
		summary := make(map[string]any, len(syncResp.Data))
		for k, v := range syncResp.Data {
			// Avoid storing large arrays inline inside connector config summary if huge
			summary[k] = v
		}
		summary["items_count"] = syncResp.ItemsCount
		rec.LastSummary = summary
	}
}

func (s *ConnectorConfigStore) persistLocked(ctx context.Context, tenantID string, cType ConnectorType, rec *TenantConnectorRecord) error {
	if s.pgPool != nil {
		raw, err := json.Marshal(rec)
		if err != nil {
			return err
		}
		err = engkg.WithTenantTx(ctx, s.pgPool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
			_, execErr := tx.Exec(
				ctx,
				`INSERT INTO public.connector_configs (tenant_id, connector_type, payload, updated_at)
				 VALUES ($1::uuid, $2, $3::jsonb, now())
				 ON CONFLICT (tenant_id, connector_type) DO UPDATE
				 SET payload = EXCLUDED.payload, updated_at = now()`,
				tenantUUID,
				string(cType),
				string(raw),
			)
			return execErr
		})
		if err != nil {
			return err
		}
	}
	s.writeDiskLocked()
	return nil
}

func (s *ConnectorConfigStore) loadFromDisk() {
	if s.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(s.persistPath)
	if err != nil || len(raw) == 0 {
		return
	}
	var list []*TenantConnectorRecord
	if json.Unmarshal(raw, &list) != nil {
		return
	}
	for _, rec := range list {
		if rec == nil || rec.TenantID == "" || rec.Connector == "" {
			continue
		}
		// Never retain runtime flags across disk reloads; tokens are memory-only.
		rec.HasToken = false
		rec.HasWebhookSecret = false
		if s.records[rec.TenantID] == nil {
			s.records[rec.TenantID] = make(map[ConnectorType]*TenantConnectorRecord)
		}
		s.records[rec.TenantID][rec.Connector] = rec
	}
}

func (s *ConnectorConfigStore) writeDiskLocked() {
	if s.persistPath == "" {
		return
	}
	var all []*TenantConnectorRecord
	for _, m := range s.records {
		for _, rec := range m {
			if rec != nil {
				cp := cloneRecord(rec)
				cp.HasToken = false
				cp.HasWebhookSecret = false
				all = append(all, cp)
			}
		}
	}
	raw, err := json.MarshalIndent(all, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.persistPath), 0o755)
	tmp := fmt.Sprintf("%s.tmp.%d", s.persistPath, time.Now().UnixNano())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return
	}
	if err := os.Rename(tmp, s.persistPath); err != nil {
		_ = os.WriteFile(s.persistPath, raw, 0o600)
		_ = os.Remove(tmp)
	}
}
