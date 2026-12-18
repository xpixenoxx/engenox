package server

import (
	"context"
	"encoding/json"
	"errors"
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

// ProposalPersistence persists ActionService ProposalRecords across service restarts.
type ProposalPersistence interface {
	Save(ctx context.Context, idempotencyKey string, rec *ProposalRecord) error
	LoadAll(ctx context.Context) ([]*ProposalRecord, error)
	ListByTenant(ctx context.Context, tenantID string, limit int) ([]*ProposalRecord, error)
	GetByID(ctx context.Context, tenantID, proposalID string) (*ProposalRecord, bool, error)
}

// PostgresProposalPersistence stores ProposalRecords in RLS-scoped `public.action_proposals`.
type PostgresProposalPersistence struct {
	pool *pgxpool.Pool
}

// NewPostgresProposalPersistence creates a Postgres-backed ProposalPersistence store.
func NewPostgresProposalPersistence(pool *pgxpool.Pool) *PostgresProposalPersistence {
	return &PostgresProposalPersistence{pool: pool}
}

func (p *PostgresProposalPersistence) Save(ctx context.Context, idempotencyKey string, rec *ProposalRecord) error {
	if p.pool == nil || rec == nil {
		return nil
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return engkg.WithTenantTx(ctx, p.pool, rec.TenantID, func(tx pgx.Tx, tenantUUID string) error {
		_, execErr := tx.Exec(
			ctx,
			`INSERT INTO public.action_proposals
			   (proposal_id, tenant_id, idempotency_key, conflict_id, state, payload, created_at, updated_at)
			 VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7, $8)
			 ON CONFLICT (proposal_id) DO UPDATE
			 SET state = EXCLUDED.state,
			     payload = EXCLUDED.payload,
			     updated_at = EXCLUDED.updated_at`,
			rec.ProposalID,
			tenantUUID,
			strings.TrimSpace(idempotencyKey),
			rec.ConflictID,
			rec.State.String(),
			string(raw),
			rec.CreatedAt.UTC(),
			rec.UpdatedAt.UTC(),
		)
		return execErr
	})
}

func (p *PostgresProposalPersistence) LoadAll(_ context.Context) ([]*ProposalRecord, error) {
	// RLS prevents cross-tenant table scans without app.tenant_id; per-tenant reads use ListByTenant/GetByID.
	return nil, nil
}

func (p *PostgresProposalPersistence) ListByTenant(ctx context.Context, tenantID string, limit int) ([]*ProposalRecord, error) {
	if p.pool == nil || strings.TrimSpace(tenantID) == "" {
		return nil, nil
	}
	if limit <= 0 {
		limit = 50
	}
	var out []*ProposalRecord
	err := engkg.WithTenantTx(ctx, p.pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		rows, qErr := tx.Query(
			ctx,
			`SELECT payload FROM public.action_proposals
			 WHERE tenant_id = $1::uuid
			 ORDER BY created_at DESC
			 LIMIT $2`,
			tenantUUID,
			limit,
		)
		if qErr != nil {
			return qErr
		}
		defer rows.Close()
		for rows.Next() {
			var raw []byte
			if scanErr := rows.Scan(&raw); scanErr != nil {
				return scanErr
			}
			var rec ProposalRecord
			if json.Unmarshal(raw, &rec) == nil {
				out = append(out, &rec)
			}
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (p *PostgresProposalPersistence) GetByID(ctx context.Context, tenantID, proposalID string) (*ProposalRecord, bool, error) {
	if p.pool == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(proposalID) == "" {
		return nil, false, nil
	}
	var out *ProposalRecord
	err := engkg.WithTenantTx(ctx, p.pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		var raw []byte
		err := tx.QueryRow(
			ctx,
			`SELECT payload FROM public.action_proposals WHERE tenant_id = $1::uuid AND proposal_id = $2`,
			tenantUUID,
			proposalID,
		).Scan(&raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var rec ProposalRecord
		if uErr := json.Unmarshal(raw, &rec); uErr == nil {
			out = &rec
		}
		return nil
	})
	if err != nil || out == nil {
		return nil, false, err
	}
	return out, true, nil
}

// FileProposalPersistence provides atomic local JSON durability when DATABASE_URL is unset.
type FileProposalPersistence struct {
	mu          sync.Mutex
	persistPath string
	items       map[string]*ProposalRecord
}

// NewFileProposalPersistence loads any saved proposals from disk on startup.
func NewFileProposalPersistence(persistPath string) *FileProposalPersistence {
	fp := &FileProposalPersistence{
		persistPath: strings.TrimSpace(persistPath),
		items:       make(map[string]*ProposalRecord),
	}
	fp.loadFromDisk()
	return fp
}

func (f *FileProposalPersistence) loadFromDisk() {
	if f.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(f.persistPath)
	if err != nil || len(raw) == 0 {
		return
	}
	var list []*ProposalRecord
	if err := json.Unmarshal(raw, &list); err != nil {
		return
	}
	for _, rec := range list {
		if rec != nil && rec.ProposalID != "" {
			f.items[rec.ProposalID] = cloneProposalRecord(rec)
		}
	}
}

func (f *FileProposalPersistence) writeLocked() error {
	if f.persistPath == "" {
		return nil
	}
	list := make([]*ProposalRecord, 0, len(f.items))
	for _, rec := range f.items {
		list = append(list, rec)
	}
	data, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	_ = os.MkdirAll(filepath.Dir(f.persistPath), 0o755)
	tmp := fmt.Sprintf("%s.tmp.%d", f.persistPath, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, f.persistPath); err != nil {
		_ = os.WriteFile(f.persistPath, data, 0o600)
		_ = os.Remove(tmp)
	}
	return nil
}

func (f *FileProposalPersistence) Save(_ context.Context, _ string, rec *ProposalRecord) error {
	if rec == nil {
		return nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.items[rec.ProposalID] = cloneProposalRecord(rec)
	return f.writeLocked()
}

func (f *FileProposalPersistence) LoadAll(_ context.Context) ([]*ProposalRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*ProposalRecord, 0, len(f.items))
	for _, rec := range f.items {
		out = append(out, cloneProposalRecord(rec))
	}
	return out, nil
}

func (f *FileProposalPersistence) ListByTenant(_ context.Context, tenantID string, limit int) ([]*ProposalRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*ProposalRecord
	for _, rec := range f.items {
		if rec.TenantID == tenantID {
			out = append(out, cloneProposalRecord(rec))
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (f *FileProposalPersistence) GetByID(_ context.Context, tenantID, proposalID string) (*ProposalRecord, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.items[proposalID]
	if !ok || rec.TenantID != tenantID {
		return nil, false, nil
	}
	return cloneProposalRecord(rec), true, nil
}
