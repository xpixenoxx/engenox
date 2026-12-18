// internal/consent/ledger.go — In-memory consent ledger (M5-thin).
//
// Records consent for the founder-network panel cohort.
// M5-thin: in-memory map. Thickening: append-only ledger + R2 mirror + GPG-signed consent.
//
// Cites: 19 §3 Panel 2 (consented panel), 25 §3 M5 (consent ledger), ADR-0007.

package consent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	engkg "github.com/engenox/kg"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ConsentRecord represents a single consent grant.
type ConsentRecord struct {
	TenantID      string
	Surface       entityv1.Surface
	Strategy      entityv1.IdentificationStrategy
	GrantedAt     time.Time
	RevokedAt     *time.Time
	Jurisdiction  string
	ConsentHash   string // hash of signed consent doc (thickening: GPG)
	Metadata      map[string]string
}

// PurposeDefinition describes a canonical GDPR Art. 6 processing purpose.
type PurposeDefinition struct {
	ID       string
	Required bool
}

// PurposeConsentState tracks a tenant's live opt-in/opt-out state for a processing purpose.
type PurposeConsentState struct {
	PurposeID string `json:"purposeId"`
	Enabled   bool   `json:"enabled"`
	Required  bool   `json:"required"`
	UpdatedAt string `json:"updatedAt"`
}

// ConsentAuditRecord represents an immutable GDPR Art. 7 log entry for a surface or purpose change.
type ConsentAuditRecord struct {
	ID           string `json:"id"`
	TenantID     string `json:"tenantId"`
	SubjectType  string `json:"subjectType"` // "surface" | "purpose"
	SubjectID    string `json:"subjectId"`
	Granted      bool   `json:"granted"`
	GrantedAt    string `json:"grantedAt,omitempty"`
	RevokedAt    string `json:"revokedAt,omitempty"`
	Version      string `json:"version"`
	Method       string `json:"method"` // "EXPLICIT" | "GRANULAR"
	Jurisdiction string `json:"jurisdiction"`
}

// DSRRecord represents a GDPR Art. 15-22 Data Subject Request tracked per tenant.
type DSRRecord struct {
	ID          string `json:"id"`
	TenantID    string `json:"tenantId"`
	Type        string `json:"type"`
	Status      string `json:"status"`
	SubmittedAt string `json:"submittedAt"`
	CompletedAt string `json:"completedAt,omitempty"`
	Details     string `json:"details"`
}

var canonicalPurposes = []PurposeDefinition{
	{ID: "perception_probing", Required: true},
	{ID: "entity_extraction", Required: false},
	{ID: "conflict_adjudication", Required: false},
	{ID: "intervention_drafting", Required: false},
	{ID: "counterfactual_estimation", Required: false},
	{ID: "corpus_worm_write", Required: true},
	{ID: "cross_family_critique", Required: false},
	{ID: "marketing_analytics", Required: false},
}

var allowedDSRTypes = map[string]bool{
	"ACCESS":             true,
	"RECTIFICATION":      true,
	"ERASURE":            true,
	"RESTRICTION":        true,
	"PORTABILITY":        true,
	"OBJECTION":          true,
	"AUTOMATED_DECISION": true,
}

// ConsentLedger manages consent records, GDPR processing purposes, Art. 7 audit logs, and DSRs.
type ConsentLedger struct {
	mu            sync.RWMutex
	persistPath   string
	pool          *pgxpool.Pool
	loadedTenants map[string]bool
	records       map[string][]*ConsentRecord            // key: tenantID
	purposes      map[string]map[string]PurposeConsentState // key: tenantID -> purposeID
	auditRecords  map[string][]ConsentAuditRecord           // key: tenantID
	dsrs          map[string][]DSRRecord                    // key: tenantID
	seq           uint64
}

type persistedLedgerState struct {
	Records      map[string][]*ConsentRecord            `json:"records"`
	Purposes     map[string]map[string]PurposeConsentState `json:"purposes"`
	AuditRecords map[string][]ConsentAuditRecord           `json:"auditRecords"`
	DSRs         map[string][]DSRRecord                    `json:"dsrs"`
	Seq          uint64                                    `json:"seq"`
}

// NewConsentLedger creates a new in-memory ledger.
func NewConsentLedger() *ConsentLedger {
	return NewConsentLedgerWithPersistence("")
}

// NewConsentLedgerWithPersistence creates a ConsentLedger backed by an optional JSON file path.
func NewConsentLedgerWithPersistence(persistPath string) *ConsentLedger {
	cl := &ConsentLedger{
		persistPath:   strings.TrimSpace(persistPath),
		loadedTenants: make(map[string]bool),
		records:       make(map[string][]*ConsentRecord),
		purposes:      make(map[string]map[string]PurposeConsentState),
		auditRecords:  make(map[string][]ConsentAuditRecord),
		dsrs:          make(map[string][]DSRRecord),
	}
	cl.loadFromDisk()
	return cl
}

// SetPostgresPool attaches a live Postgres pool for RLS-scoped persistence.
func (cl *ConsentLedger) SetPostgresPool(pool *pgxpool.Pool) {
	cl.mu.Lock()
	cl.pool = pool
	cl.mu.Unlock()
}

type tenantStateSnapshot struct {
	Records  []*ConsentRecord              `json:"records"`
	Purposes map[string]PurposeConsentState `json:"purposes"`
}

func (cl *ConsentLedger) ensureTenantHydrated(tenantID string) {
	if strings.TrimSpace(tenantID) == "" {
		return
	}
	cl.mu.RLock()
	pool := cl.pool
	already := cl.loadedTenants[tenantID]
	cl.mu.RUnlock()
	if pool == nil || already {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	var snap tenantStateSnapshot
	var hasState bool
	var auditList []ConsentAuditRecord
	var dsrList []DSRRecord

	err := engkg.WithTenantTx(ctx, pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		var stateRaw []byte
		err := tx.QueryRow(ctx, `SELECT payload FROM public.consent_state WHERE tenant_id = $1::uuid`, tenantUUID).Scan(&stateRaw)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if err == nil && len(stateRaw) > 0 {
			if uErr := json.Unmarshal(stateRaw, &snap); uErr == nil {
				hasState = true
			}
		}

		aRows, aErr := tx.Query(
			ctx,
			`SELECT payload FROM public.consent_audit_log WHERE tenant_id = $1::uuid ORDER BY recorded_at ASC`,
			tenantUUID,
		)
		if aErr != nil {
			return aErr
		}
		for aRows.Next() {
			var raw []byte
			if scanErr := aRows.Scan(&raw); scanErr == nil {
				var rec ConsentAuditRecord
				if json.Unmarshal(raw, &rec) == nil {
					auditList = append(auditList, rec)
				}
			}
		}
		aRows.Close()

		dRows, dErr := tx.Query(
			ctx,
			`SELECT payload FROM public.data_subject_requests WHERE tenant_id = $1::uuid ORDER BY submitted_at ASC`,
			tenantUUID,
		)
		if dErr != nil {
			return dErr
		}
		for dRows.Next() {
			var raw []byte
			if scanErr := dRows.Scan(&raw); scanErr == nil {
				var rec DSRRecord
				if json.Unmarshal(raw, &rec) == nil {
					dsrList = append(dsrList, rec)
				}
			}
		}
		dRows.Close()
		return nil
	})
	if err != nil {
		return
	}

	cl.mu.Lock()
	defer cl.mu.Unlock()
	cl.loadedTenants[tenantID] = true
	if hasState {
		if snap.Records != nil {
			cl.records[tenantID] = snap.Records
		}
		if snap.Purposes != nil {
			cl.purposes[tenantID] = snap.Purposes
		}
	}
	if len(auditList) > 0 {
		cl.auditRecords[tenantID] = auditList
	}
	if len(dsrList) > 0 {
		cl.dsrs[tenantID] = dsrList
	}
}

func (cl *ConsentLedger) syncTenantStateToPostgres(tenantID string) {
	cl.mu.RLock()
	pool := cl.pool
	if pool == nil {
		cl.mu.RUnlock()
		return
	}
	snap := tenantStateSnapshot{
		Records:  append([]*ConsentRecord(nil), cl.records[tenantID]...),
		Purposes: make(map[string]PurposeConsentState, len(cl.purposes[tenantID])),
	}
	for k, v := range cl.purposes[tenantID] {
		snap.Purposes[k] = v
	}
	audits := append([]ConsentAuditRecord(nil), cl.auditRecords[tenantID]...)
	dsrs := append([]DSRRecord(nil), cl.dsrs[tenantID]...)
	cl.mu.RUnlock()

	rawState, err := json.Marshal(snap)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	if dbErr := engkg.WithTenantTx(ctx, pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		if _, err := tx.Exec(
			ctx,
			`INSERT INTO public.consent_state (tenant_id, payload, updated_at)
			 VALUES ($1::uuid, $2::jsonb, now())
			 ON CONFLICT (tenant_id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
			tenantUUID,
			string(rawState),
		); err != nil {
			return err
		}
		for _, a := range audits {
			rawA, err := json.Marshal(a)
			if err != nil {
				continue
			}
			if _, err := tx.Exec(
				ctx,
				`INSERT INTO public.consent_audit_log (id, tenant_id, subject_type, subject_id, granted, payload)
				 VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb)
				 ON CONFLICT (id) DO NOTHING`,
				a.ID,
				tenantUUID,
				a.SubjectType,
				a.SubjectID,
				a.Granted,
				string(rawA),
			); err != nil {
				return err
			}
		}
		for _, d := range dsrs {
			rawD, err := json.Marshal(d)
			if err != nil {
				continue
			}
			if _, err := tx.Exec(
				ctx,
				`INSERT INTO public.data_subject_requests (id, tenant_id, request_type, status, payload, updated_at)
				 VALUES ($1, $2::uuid, $3, $4, $5::jsonb, now())
				 ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, payload = EXCLUDED.payload, updated_at = now()`,
				d.ID,
				tenantUUID,
				d.Type,
				d.Status,
				string(rawD),
			); err != nil {
				return err
			}
		}
		return nil
	}); dbErr != nil {
		log.Printf("[perception][consent] postgres persist failed for tenant=%s: %v", tenantID, dbErr)
	}
}

// HasTenantRecords reports whether any surface consent grants/revocations exist for the tenant.
func (cl *ConsentLedger) HasTenantRecords(tenantID string) bool {
	cl.ensureTenantHydrated(tenantID)
	cl.mu.RLock()
	defer cl.mu.RUnlock()
	return len(cl.records[tenantID]) > 0
}

func (cl *ConsentLedger) loadFromDisk() {
	if cl.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(cl.persistPath)
	if err != nil {
		return
	}
	var state persistedLedgerState
	if err := json.Unmarshal(raw, &state); err != nil {
		return
	}
	if state.Records != nil {
		cl.records = state.Records
	}
	if state.Purposes != nil {
		cl.purposes = state.Purposes
	}
	if state.AuditRecords != nil {
		cl.auditRecords = state.AuditRecords
	}
	if state.DSRs != nil {
		cl.dsrs = state.DSRs
	}
	cl.seq = state.Seq
}

func (cl *ConsentLedger) persistLocked() {
	if cl.persistPath == "" {
		return
	}
	state := persistedLedgerState{
		Records:      cl.records,
		Purposes:     cl.purposes,
		AuditRecords: cl.auditRecords,
		DSRs:         cl.dsrs,
		Seq:          cl.seq,
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return
	}
	dir := filepath.Dir(cl.persistPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return
	}
	tmpPath := cl.persistPath + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmpPath, cl.persistPath)
}

// RecordConsent adds a new consent grant.
func (cl *ConsentLedger) RecordConsent(tenantID string, surface entityv1.Surface, strategy entityv1.IdentificationStrategy, jurisdiction string) *ConsentRecord {
	cl.mu.Lock()
	defer cl.mu.Unlock()

	now := time.Now().UTC()
	record := &ConsentRecord{
		TenantID:     tenantID,
		Surface:      surface,
		Strategy:     strategy,
		GrantedAt:    now,
		Jurisdiction: jurisdiction,
		Metadata:     make(map[string]string),
	}

	cl.records[tenantID] = append(cl.records[tenantID], record)
	cl.seq++
	ts := now.Format(time.RFC3339)
	cl.auditRecords[tenantID] = append(cl.auditRecords[tenantID], ConsentAuditRecord{
		ID:           fmt.Sprintf("crec-%d", cl.seq),
		TenantID:     tenantID,
		SubjectType:  "surface",
		SubjectID:    surface.String(),
		Granted:      true,
		GrantedAt:    ts,
		Version:      "v1.2.0",
		Method:       "EXPLICIT",
		Jurisdiction: jurisdictionOrDefault(jurisdiction),
	})
	cl.persistLocked()
	go cl.syncTenantStateToPostgres(tenantID)
	return record
}

// RevokeConsent marks all active consent records for tenant+surface as revoked.
func (cl *ConsentLedger) RevokeConsent(tenantID string, surface entityv1.Surface) bool {
	cl.mu.Lock()
	defer cl.mu.Unlock()

	revoked := false
	now := time.Now().UTC()
	records := cl.records[tenantID]
	lastJurisdiction := "GDPR_EU"
	for _, r := range records {
		if r.Surface == surface && r.RevokedAt == nil {
			ts := now
			r.RevokedAt = &ts
			revoked = true
			if r.Jurisdiction != "" {
				lastJurisdiction = r.Jurisdiction
			}
		}
	}
	if revoked {
		cl.seq++
		cl.auditRecords[tenantID] = append(cl.auditRecords[tenantID], ConsentAuditRecord{
			ID:           fmt.Sprintf("crec-%d", cl.seq),
			TenantID:     tenantID,
			SubjectType:  "surface",
			SubjectID:    surface.String(),
			Granted:      false,
			RevokedAt:    now.Format(time.RFC3339),
			Version:      "v1.2.0",
			Method:       "GRANULAR",
			Jurisdiction: jurisdictionOrDefault(lastJurisdiction),
		})
		cl.persistLocked()
		go cl.syncTenantStateToPostgres(tenantID)
	}
	return revoked
}

func jurisdictionOrDefault(j string) string {
	if j == "" {
		return "LOCAL"
	}
	return j
}

func (cl *ConsentLedger) ensurePurposesLocked(tenantID string) map[string]PurposeConsentState {
	if existing, ok := cl.purposes[tenantID]; ok {
		return existing
	}
	now := time.Now().UTC().Format(time.RFC3339)
	m := make(map[string]PurposeConsentState, len(canonicalPurposes))
	for _, def := range canonicalPurposes {
		m[def.ID] = PurposeConsentState{
			PurposeID: def.ID,
			Enabled:   true,
			Required:  def.Required,
			UpdatedAt: now,
		}
		cl.seq++
		cl.auditRecords[tenantID] = append(cl.auditRecords[tenantID], ConsentAuditRecord{
			ID:           fmt.Sprintf("crec-%d", cl.seq),
			TenantID:     tenantID,
			SubjectType:  "purpose",
			SubjectID:    def.ID,
			Granted:      true,
			GrantedAt:    now,
			Version:      "v1.2.0",
			Method:       methodForRequired(def.Required),
			Jurisdiction: "GDPR_EU",
		})
	}
	cl.purposes[tenantID] = m
	cl.persistLocked()
	go cl.syncTenantStateToPostgres(tenantID)
	return m
}

func methodForRequired(req bool) string {
	if req {
		return "EXPLICIT"
	}
	return "GRANULAR"
}

// ListPurposes returns ordered GDPR processing purpose states for a tenant (initializing defaults on first read).
func (cl *ConsentLedger) ListPurposes(tenantID string) []PurposeConsentState {
	cl.ensureTenantHydrated(tenantID)
	cl.mu.Lock()
	defer cl.mu.Unlock()

	m := cl.ensurePurposesLocked(tenantID)
	out := make([]PurposeConsentState, 0, len(canonicalPurposes))
	for _, def := range canonicalPurposes {
		if st, ok := m[def.ID]; ok {
			out = append(out, st)
		}
	}
	return out
}

// SetPurposeConsent toggles a non-required GDPR processing purpose for a tenant and appends an Art. 7 audit record.
func (cl *ConsentLedger) SetPurposeConsent(tenantID, purposeID string, granted bool, jurisdiction string) (PurposeConsentState, error) {
	cl.ensureTenantHydrated(tenantID)
	cl.mu.Lock()
	defer cl.mu.Unlock()

	m := cl.ensurePurposesLocked(tenantID)
	cur, ok := m[purposeID]
	if !ok {
		return PurposeConsentState{}, fmt.Errorf("unknown processing purpose %q", purposeID)
	}
	if cur.Required && !granted {
		return PurposeConsentState{}, fmt.Errorf("cannot disable required purpose %q", purposeID)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	cur.Enabled = granted
	cur.UpdatedAt = now
	m[purposeID] = cur

	cl.seq++
	rec := ConsentAuditRecord{
		ID:           fmt.Sprintf("crec-%d", cl.seq),
		TenantID:     tenantID,
		SubjectType:  "purpose",
		SubjectID:    purposeID,
		Granted:      granted,
		Version:      "v1.2.0",
		Method:       "GRANULAR",
		Jurisdiction: jurisdictionOrDefault(jurisdiction),
	}
	if granted {
		rec.GrantedAt = now
	} else {
		rec.RevokedAt = now
	}
	cl.auditRecords[tenantID] = append(cl.auditRecords[tenantID], rec)
	cl.persistLocked()
	go cl.syncTenantStateToPostgres(tenantID)
	return cur, nil
}

// ListAuditRecords returns immutable GDPR Art. 7 consent audit entries for a tenant newest-first.
func (cl *ConsentLedger) ListAuditRecords(tenantID string) []ConsentAuditRecord {
	cl.ensureTenantHydrated(tenantID)
	cl.mu.Lock()
	defer cl.mu.Unlock()

	_ = cl.ensurePurposesLocked(tenantID)
	recs := cl.auditRecords[tenantID]
	out := make([]ConsentAuditRecord, 0, len(recs))
	for i := len(recs) - 1; i >= 0; i-- {
		out = append(out, recs[i])
	}
	return out
}

// ListDSRs returns all Data Subject Requests submitted for a tenant newest-first (empty by default).
func (cl *ConsentLedger) ListDSRs(tenantID string) []DSRRecord {
	cl.ensureTenantHydrated(tenantID)
	cl.mu.RLock()
	defer cl.mu.RUnlock()

	recs := cl.dsrs[tenantID]
	out := make([]DSRRecord, 0, len(recs))
	for i := len(recs) - 1; i >= 0; i-- {
		out = append(out, recs[i])
	}
	return out
}

// SubmitDSR creates a real GDPR Art. 15-22 Data Subject Request for the calling tenant.
func (cl *ConsentLedger) SubmitDSR(tenantID, dsrType, details string) (DSRRecord, error) {
	cleanType := ""
	if dsrType != "" {
		cleanType = dsrType
	}
	if !allowedDSRTypes[cleanType] {
		return DSRRecord{}, fmt.Errorf("invalid DSR type %q", dsrType)
	}
	if len(details) == 0 {
		return DSRRecord{}, fmt.Errorf("details are required for Data Subject Request")
	}

	cl.mu.Lock()
	defer cl.mu.Unlock()

	cl.seq++
	now := time.Now().UTC().Format(time.RFC3339)
	rec := DSRRecord{
		ID:          fmt.Sprintf("dsr-%d", cl.seq),
		TenantID:    tenantID,
		Type:        cleanType,
		Status:      "PENDING",
		SubmittedAt: now,
		Details:     details,
	}
	cl.dsrs[tenantID] = append(cl.dsrs[tenantID], rec)
	cl.persistLocked()
	go cl.syncTenantStateToPostgres(tenantID)
	return rec, nil
}

// UpdateDSRStatus advances a tenant's Data Subject Request status (IN_PROGRESS | COMPLETED | REJECTED).
func (cl *ConsentLedger) UpdateDSRStatus(tenantID, dsrID, status string) (DSRRecord, error) {
	if status != "PENDING" && status != "IN_PROGRESS" && status != "COMPLETED" && status != "REJECTED" {
		return DSRRecord{}, fmt.Errorf("invalid DSR status %q", status)
	}

	cl.ensureTenantHydrated(tenantID)
	cl.mu.Lock()
	defer cl.mu.Unlock()

	list := cl.dsrs[tenantID]
	for i := range list {
		if list[i].ID == dsrID {
			list[i].Status = status
			if status == "COMPLETED" {
				list[i].CompletedAt = time.Now().UTC().Format(time.RFC3339)
			} else {
				list[i].CompletedAt = ""
			}
			cl.dsrs[tenantID] = list
			cl.persistLocked()
			go cl.syncTenantStateToPostgres(tenantID)
			return list[i], nil
		}
	}
	return DSRRecord{}, fmt.Errorf("DSR %q not found for tenant", dsrID)
}

// HasConsent checks if valid active consent exists as the latest record for tenant+surface.
func (cl *ConsentLedger) HasConsent(tenantID string, surface entityv1.Surface) bool {
	return cl.GetStatus(tenantID, surface) == ConsentStatusGranted
}

// GetConsentStrategy returns the identification strategy for tenant+surface from the latest active record.
func (cl *ConsentLedger) GetConsentStrategy(tenantID string, surface entityv1.Surface) (entityv1.IdentificationStrategy, bool) {
	cl.ensureTenantHydrated(tenantID)
	cl.mu.RLock()
	defer cl.mu.RUnlock()

	records := cl.records[tenantID]
	for i := len(records) - 1; i >= 0; i-- {
		r := records[i]
		if r.Surface == surface {
			if r.RevokedAt != nil {
				return entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_UNSPECIFIED, false
			}
			return r.Strategy, true
		}
	}
	return entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_UNSPECIFIED, false
}

// ListConsented returns all active consent records for a tenant.
func (cl *ConsentLedger) ListConsented(tenantID string) []*ConsentRecord {
	cl.mu.RLock()
	defer cl.mu.RUnlock()

	records := cl.records[tenantID]
	var active []*ConsentRecord
	for _, r := range records {
		if r.RevokedAt == nil {
			active = append(active, r)
		}
	}
	return active
}

// AllRecords returns all records (for admin/debug).
func (cl *ConsentLedger) AllRecords() map[string][]*ConsentRecord {
	cl.mu.RLock()
	defer cl.mu.RUnlock()

	result := make(map[string][]*ConsentRecord)
	for k, v := range cl.records {
		copy := make([]*ConsentRecord, len(v))
		for i, r := range v {
			copy[i] = r
		}
		result[k] = copy
	}
	return result
}

// SeedFixtureCohort seeds the founder-network panel cohort (3 tenants, 5 surfaces each, RCT_ELIGIBLE).
func (cl *ConsentLedger) SeedFixtureCohort() error {
	tenants := []struct {
		tenantID     string
		jurisdiction string
	}{
		{"tenant-founder-1", "US-CA"},
		{"tenant-founder-2", "US-NY"},
		{"tenant-founder-3", "EU-DE"},
	}

	for _, t := range tenants {
		for _, surface := range []entityv1.Surface{
			entityv1.Surface_SURFACE_CHATGPT,
			entityv1.Surface_SURFACE_PERPLEXITY,
			entityv1.Surface_SURFACE_GEMINI,
			entityv1.Surface_SURFACE_GROK,
			entityv1.Surface_SURFACE_CLAUDE,
		} {
			cl.RecordConsent(t.tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE, t.jurisdiction)
		}
	}

	return nil
}

// ConsentStatus represents the consent status for a surface.
type ConsentStatus string

const (
	ConsentStatusGranted  ConsentStatus = "GRANTED"
	ConsentStatusRevoked  ConsentStatus = "REVOKED"
	ConsentStatusAbsent   ConsentStatus = "ABSENT"
)

// GetStatus returns the consent status from the latest record for tenant+surface.
func (cl *ConsentLedger) GetStatus(tenantID string, surface entityv1.Surface) ConsentStatus {
	cl.ensureTenantHydrated(tenantID)
	cl.mu.RLock()
	defer cl.mu.RUnlock()

	records := cl.records[tenantID]
	for i := len(records) - 1; i >= 0; i-- {
		r := records[i]
		if r.Surface == surface {
			if r.RevokedAt != nil {
				return ConsentStatusRevoked
			}
			return ConsentStatusGranted
		}
	}
	return ConsentStatusAbsent
}

// LatestRecord returns the most recent consent record (granted or revoked) for tenant+surface.
func (cl *ConsentLedger) LatestRecord(tenantID string, surface entityv1.Surface) (*ConsentRecord, bool) {
	cl.mu.RLock()
	defer cl.mu.RUnlock()

	records := cl.records[tenantID]
	for i := len(records) - 1; i >= 0; i-- {
		if records[i].Surface == surface {
			r := *records[i]
			return &r, true
		}
	}
	return nil, false
}

// ValidateProbe checks if a probe should run for tenant+surface.
func (cl *ConsentLedger) ValidateProbe(tenantID string, surface entityv1.Surface) (bool, entityv1.IdentificationStrategy, string) {
	status := cl.GetStatus(tenantID, surface)
	switch status {
	case ConsentStatusGranted:
		strategy, ok := cl.GetConsentStrategy(tenantID, surface)
		if !ok {
			strategy = entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_UNSPECIFIED
		}
		return true, strategy, ""
	case ConsentStatusRevoked:
		return false, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_UNSPECIFIED, fmt.Sprintf("consent revoked for surface %s", surface)
	default:
		return false, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_UNSPECIFIED, fmt.Sprintf("no consent for surface %s", surface)
	}
}