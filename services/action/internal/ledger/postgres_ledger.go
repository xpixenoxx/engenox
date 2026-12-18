package ledger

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
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// PostgresDialLedger implements LedgerStore backed by RLS-scoped `public.dial_ledger`.
type PostgresDialLedger struct {
	pool *pgxpool.Pool
}

// NewPostgresDialLedger creates a Postgres-backed append-only DialLedger.
func NewPostgresDialLedger(pool *pgxpool.Pool) *PostgresDialLedger {
	return &PostgresDialLedger{pool: pool}
}

func (l *PostgresDialLedger) Append(ctx context.Context, entry DialLedgerEntry) error {
	rowID := strings.TrimSpace(entry.ID)
	if _, err := uuid.Parse(rowID); err != nil {
		rowID = uuid.NewString()
	}
	reasons := entry.Reasons
	if reasons == nil {
		reasons = []string{}
	}
	reasonsJSON, err := json.Marshal(reasons)
	if err != nil {
		return err
	}
	txTime := entry.TxTime.UTC()
	if txTime.IsZero() {
		txTime = time.Now().UTC()
	}

	return engkg.WithTenantTx(ctx, l.pool, entry.TenantID, func(tx pgx.Tx, tenantUUID string) error {
		_, execErr := tx.Exec(
			ctx,
			`INSERT INTO public.dial_ledger (id, tenant_id, action, axis_count, decision, reasons, tx_time)
			 VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, $7)
			 ON CONFLICT (id) DO NOTHING`,
			rowID,
			tenantUUID,
			string(entry.Action),
			entry.AxisCount,
			string(entry.Decision),
			string(reasonsJSON),
			txTime,
		)
		return execErr
	})
}

func (l *PostgresDialLedger) LastFor(ctx context.Context, tenantID string) (*DialLedgerEntry, error) {
	rows, err := l.ListFor(ctx, tenantID, 1)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	top := rows[0]
	return &top, nil
}

func (l *PostgresDialLedger) ListFor(ctx context.Context, tenantID string, limit int) ([]DialLedgerEntry, error) {
	if limit <= 0 {
		limit = 50
	}
	var out []DialLedgerEntry
	err := engkg.WithTenantTx(ctx, l.pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		rows, qErr := tx.Query(
			ctx,
			`SELECT id::text, action, axis_count, decision, reasons, tx_time
			 FROM public.dial_ledger
			 WHERE tenant_id = $1::uuid
			 ORDER BY tx_time DESC
			 LIMIT $2`,
			tenantUUID,
			limit,
		)
		if qErr != nil {
			return qErr
		}
		defer rows.Close()

		for rows.Next() {
			var (
				id, actionStr, decisionStr string
				axisCount                  int
				reasonsRaw                 []byte
				txTime                     time.Time
			)
			if scanErr := rows.Scan(&id, &actionStr, &axisCount, &decisionStr, &reasonsRaw, &txTime); scanErr != nil {
				return scanErr
			}
			var reasons []string
			_ = json.Unmarshal(reasonsRaw, &reasons)
			dialLvl := "propose"
			if actionStr == string(DialActionDemote) {
				dialLvl = "read"
			} else if actionStr == string(DialActionEscalate) && decisionStr == string(DialDecisionAllow) {
				dialLvl = "execute_with_approval"
			}
			out = append(out, DialLedgerEntry{
				ID:          id,
				TenantID:    tenantID,
				Action:      DialAction(actionStr),
				AxisCount:   axisCount,
				Decision:    DialDecision(decisionStr),
				Reasons:     reasons,
				TxTime:      txTime.UTC(),
				BlastRadius: "single_page",
				DialLevel:   dialLvl,
			})
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	if out == nil {
		return []DialLedgerEntry{}, nil
	}
	return out, nil
}

// FileDialLedger adds atomic local JSON durability to InMemoryDialLedger when DATABASE_URL is unset.
type FileDialLedger struct {
	*InMemoryDialLedger
	persistMu   sync.Mutex
	persistPath string
}

// NewFileDialLedger constructs a disk-backed DialLedger restoring prior entries from persistPath.
func NewFileDialLedger(persistPath string) *FileDialLedger {
	fl := &FileDialLedger{
		InMemoryDialLedger: NewInMemoryDialLedger(),
		persistPath:        strings.TrimSpace(persistPath),
	}
	fl.loadFromDisk()
	return fl
}

func (l *FileDialLedger) loadFromDisk() {
	if l.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(l.persistPath)
	if err != nil || len(raw) == 0 {
		return
	}
	var rows []DialLedgerEntry
	if err := json.Unmarshal(raw, &rows); err != nil {
		return
	}
	l.mu.Lock()
	l.rows = rows
	l.mu.Unlock()
}

func (l *FileDialLedger) Append(ctx context.Context, entry DialLedgerEntry) error {
	if err := l.InMemoryDialLedger.Append(ctx, entry); err != nil {
		return err
	}
	if l.persistPath == "" {
		return nil
	}
	l.mu.RLock()
	snapshot := append([]DialLedgerEntry(nil), l.rows...)
	l.mu.RUnlock()

	l.persistMu.Lock()
	defer l.persistMu.Unlock()
	data, err := json.MarshalIndent(snapshot, "", "  ")
	if err != nil {
		return nil
	}
	_ = os.MkdirAll(filepath.Dir(l.persistPath), 0o755)
	tmp := fmt.Sprintf("%s.tmp.%d", l.persistPath, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return nil
	}
	if err := os.Rename(tmp, l.persistPath); err != nil {
		_ = os.WriteFile(l.persistPath, data, 0o600)
		_ = os.Remove(tmp)
	}
	return nil
}

// Verify err is used only cleanly if needed
var _ = errors.New
