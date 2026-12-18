// Package pixel implements F8 (AI-Referral Pixel): conservative, zero-PII
// first-party attribution for AI answer engine referrals (ChatGPT, Perplexity,
// Gemini, Claude, Grok). Revenue attribution is intentionally excluded in MVP;
// unattributed / stripped-referrer traffic is tracked transparently alongside
// verified AI referrals so headline metrics never overpromise.
package pixel

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	engkg "github.com/engenox/kg"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/protobuf/types/known/timestamppb"
)

const (
	// DefaultMaxEventsPerMinute caps per-site-key ingestion bursts.
	DefaultMaxEventsPerMinute = 120
	maxEventsPerTenant        = 1000
	candorDisclosureText      = "Conservative lower bound: AI engines frequently strip HTTP referrers or answer without clicks. Mention-rate lift remains the MVP north star; revenue attribution is intentionally excluded."
)

var (
	ErrInvalidKey  = errors.New("invalid or unknown pixel site key")
	ErrMissingKey  = errors.New("pixel site key is required")
	ErrRateLimited = errors.New("pixel ingestion rate limit exceeded")
)

var canonicalSurfaces = []string{"CHATGPT", "PERPLEXITY", "GEMINI", "CLAUDE", "GROK"}

// SiteConfig stores the per-tenant opaque site key and optional domain restriction.
type SiteConfig struct {
	TenantID      string    `json:"tenantId"`
	SiteKey       string    `json:"siteKey"`
	AllowedDomain string    `json:"allowedDomain,omitempty"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

// ReferralEvent is a zero-PII normalized pixel beacon.
type ReferralEvent struct {
	ID           string    `json:"id"`
	TenantID     string    `json:"tenantId"`
	Surface      string    `json:"surface"`
	Confidence   string    `json:"confidence"`
	ReferrerHost string    `json:"referrerHost,omitempty"`
	LandingPath  string    `json:"landingPath"`
	UTMSource    string    `json:"utmSource,omitempty"`
	UTMMedium    string    `json:"utmMedium,omitempty"`
	SessionHash  string    `json:"sessionHash,omitempty"`
	ReceivedAt   time.Time `json:"receivedAt"`
	IsTest       bool      `json:"isTest,omitempty"`
}

// IngestRequest is the public beacon payload (uses opaque SiteKey, never tenantId).
type IngestRequest struct {
	Key         string `json:"key"`
	Referrer    string `json:"referrer,omitempty"`
	LandingURL  string `json:"landingUrl,omitempty"`
	LandingPath string `json:"landingPath,omitempty"`
	UTMSource   string `json:"utmSource,omitempty"`
	UTMMedium   string `json:"utmMedium,omitempty"`
	SessionHash string `json:"sessionHash,omitempty"`
	IsTest      bool   `json:"isTest,omitempty"`
}

// DailyBucket summarizes one UTC day of pixel traffic.
type DailyBucket struct {
	Date         string `json:"date"`
	AIReferrals  int    `json:"aiReferrals"`
	Unattributed int    `json:"unattributed"`
}

// PathCount tracks most visited landing paths for AI-referred sessions.
type PathCount struct {
	Path  string `json:"path"`
	Count int    `json:"count"`
}

// Summary aggregates tenant-scoped pixel telemetry with explicit Candor limits.
type Summary struct {
	SiteKey               string          `json:"siteKey"`
	AllowedDomain         string          `json:"allowedDomain,omitempty"`
	TotalEvents           int             `json:"totalEvents"`
	TotalAIReferrals      int             `json:"totalAiReferrals"`
	HighConfidenceCount   int             `json:"highConfidenceCount"`
	MediumConfidenceCount int             `json:"mediumConfidenceCount"`
	UnattributedCount     int             `json:"unattributedCount"`
	UniqueSessions        int             `json:"uniqueSessions"`
	Verified              bool            `json:"verified"`
	BySurface             map[string]int  `json:"bySurface"`
	DailySeries           []DailyBucket   `json:"dailySeries"`
	TopLandingPaths       []PathCount     `json:"topLandingPaths"`
	RecentEvents          []ReferralEvent `json:"recentEvents"`
	LastEventAt           string          `json:"lastEventAt,omitempty"`
	CandorNotice          string          `json:"candorNotice"`
}

// Config configures a Store instance.
type Config struct {
	KG                 engkg.AssertionStore
	PostgresPool       *pgxpool.Pool
	PersistPath        string
	MaxEventsPerMinute int
}

type persistedState struct {
	Configs map[string]*SiteConfig    `json:"configs"`
	Events  map[string][]ReferralEvent `json:"events"`
}

// Store manages per-tenant opaque site keys, rate limits, events, and optional Postgres + KG writes.
type Store struct {
	mu                 sync.RWMutex
	kg                 engkg.AssertionStore
	pool               *pgxpool.Pool
	persistPath        string
	maxEventsPerMinute int
	nowFn              func() time.Time

	loadedTenants   map[string]bool
	configsByTenant map[string]*SiteConfig
	tenantByKey     map[string]string
	eventsByTenant  map[string][]ReferralEvent
	rateByKey       map[string][]time.Time
}

// NewStore builds a Store and loads persisted state if PersistPath exists.
func NewStore(cfg Config) *Store {
	limit := cfg.MaxEventsPerMinute
	if limit <= 0 {
		limit = DefaultMaxEventsPerMinute
	}
	s := &Store{
		kg:                 cfg.KG,
		pool:               cfg.PostgresPool,
		persistPath:        strings.TrimSpace(cfg.PersistPath),
		maxEventsPerMinute: limit,
		nowFn:              func() time.Time { return time.Now().UTC() },
		loadedTenants:      make(map[string]bool),
		configsByTenant:    make(map[string]*SiteConfig),
		tenantByKey:        make(map[string]string),
		eventsByTenant:     make(map[string][]ReferralEvent),
		rateByKey:          make(map[string][]time.Time),
	}
	s.loadLocked()
	return s
}

func (s *Store) ensureTenantHydrated(tenantID string) {
	if s.pool == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	s.mu.RLock()
	already := s.loadedTenants[tenantID]
	s.mu.RUnlock()
	if already {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	var loadedCfg *SiteConfig
	var loadedEvents []ReferralEvent
	err := engkg.WithTenantTx(ctx, s.pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		var rawCfg []byte
		err := tx.QueryRow(
			ctx,
			`SELECT payload FROM public.pixel_site_configs WHERE tenant_id = $1::uuid ORDER BY created_at DESC LIMIT 1`,
			tenantUUID,
		).Scan(&rawCfg)
		if err == nil && len(rawCfg) > 0 {
			var cfg SiteConfig
			if json.Unmarshal(rawCfg, &cfg) == nil && cfg.SiteKey != "" {
				loadedCfg = &cfg
			}
		}

		eRows, eErr := tx.Query(
			ctx,
			`SELECT payload FROM public.pixel_events WHERE tenant_id = $1::uuid ORDER BY observed_at ASC LIMIT $2`,
			tenantUUID,
			maxEventsPerTenant,
		)
		if eErr != nil {
			return eErr
		}
		defer eRows.Close()
		for eRows.Next() {
			var rawEv []byte
			if scanErr := eRows.Scan(&rawEv); scanErr == nil {
				var ev ReferralEvent
				if json.Unmarshal(rawEv, &ev) == nil {
					loadedEvents = append(loadedEvents, ev)
				}
			}
		}
		return eRows.Err()
	})
	if err != nil {
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadedTenants[tenantID] = true
	if loadedCfg != nil {
		s.configsByTenant[tenantID] = loadedCfg
		s.tenantByKey[loadedCfg.SiteKey] = tenantID
	}
	if len(loadedEvents) > 0 {
		s.eventsByTenant[tenantID] = loadedEvents
	}
}

func (s *Store) persistConfigPostgres(tenantID string, cfg SiteConfig) {
	if s.pool == nil {
		return
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if dbErr := engkg.WithTenantTx(ctx, s.pool, tenantID, func(tx pgx.Tx, tenantUUID string) error {
		_, err := tx.Exec(
			ctx,
			`INSERT INTO public.pixel_site_configs (site_key, tenant_id, payload)
			 VALUES ($1, $2::uuid, $3::jsonb)
			 ON CONFLICT (site_key) DO UPDATE SET payload = EXCLUDED.payload`,
			cfg.SiteKey,
			tenantUUID,
			string(raw),
		)
		return err
	}); dbErr != nil {
		log.Printf("[perception][pixel] persist site config postgres failed for tenant=%s: %v", tenantID, dbErr)
	}
}

func (s *Store) persistEventPostgres(ev ReferralEvent, siteKey string) {
	if s.pool == nil {
		return
	}
	raw, err := json.Marshal(ev)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if dbErr := engkg.WithTenantTx(ctx, s.pool, ev.TenantID, func(tx pgx.Tx, tenantUUID string) error {
		_, err := tx.Exec(
			ctx,
			`INSERT INTO public.pixel_events (event_id, tenant_id, site_key, surface, confidence, landing_path, payload, observed_at)
			 VALUES ($1, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8)
			 ON CONFLICT (event_id) DO NOTHING`,
			ev.ID,
			tenantUUID,
			siteKey,
			ev.Surface,
			ev.Confidence,
			ev.LandingPath,
			string(raw),
			ev.ReceivedAt.UTC(),
		)
		return err
	}); dbErr != nil {
		log.Printf("[perception][pixel] persist event postgres failed for id=%s tenant=%s: %v", ev.ID, ev.TenantID, dbErr)
	}
}

func generateSiteKey() string {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("pxk_%d", time.Now().UTC().UnixNano())
	}
	return "pxk_" + hex.EncodeToString(buf[:])
}

func generateEventID() string {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("pxev_%d", time.Now().UTC().UnixNano())
	}
	return "pxev_" + hex.EncodeToString(buf[:])
}

// ClassifyReferral determines the AI surface and confidence conservatively.
// Unknown or stripped referrers become UNATTRIBUTED and never inflate AI counts.
func ClassifyReferral(referrer, utmSource, _ string) (surface, confidence, referrerHost string) {
	rawRef := strings.TrimSpace(referrer)
	if rawRef != "" {
		if !strings.Contains(rawRef, "://") {
			rawRef = "https://" + rawRef
		}
		if parsed, err := url.Parse(rawRef); err == nil {
			host := strings.ToLower(strings.TrimPrefix(parsed.Hostname(), "www."))
			referrerHost = host
			if s := matchAIHost(host); s != "" {
				return s, "HIGH", referrerHost
			}
		}
	}

	utm := strings.ToLower(strings.TrimSpace(utmSource))
	if utm != "" {
		switch {
		case strings.Contains(utm, "chatgpt") || strings.Contains(utm, "openai"):
			return "CHATGPT", "MEDIUM", referrerHost
		case strings.Contains(utm, "perplexity"):
			return "PERPLEXITY", "MEDIUM", referrerHost
		case strings.Contains(utm, "gemini") || strings.Contains(utm, "bard"):
			return "GEMINI", "MEDIUM", referrerHost
		case strings.Contains(utm, "claude") || strings.Contains(utm, "anthropic"):
			return "CLAUDE", "MEDIUM", referrerHost
		case strings.Contains(utm, "grok") || strings.Contains(utm, "xai"):
			return "GROK", "MEDIUM", referrerHost
		}
	}

	return "UNATTRIBUTED", "UNATTRIBUTED", referrerHost
}

func matchAIHost(host string) string {
	switch {
	case host == "chatgpt.com" || strings.HasSuffix(host, ".chatgpt.com") ||
		host == "chat.openai.com" || host == "openai.com" || strings.HasSuffix(host, ".openai.com"):
		return "CHATGPT"
	case host == "perplexity.ai" || strings.HasSuffix(host, ".perplexity.ai"):
		return "PERPLEXITY"
	case host == "gemini.google.com" || host == "bard.google.com" || host == "aistudio.google.com":
		return "GEMINI"
	case host == "claude.ai" || strings.HasSuffix(host, ".claude.ai") ||
		host == "anthropic.com" || strings.HasSuffix(host, ".anthropic.com"):
		return "CLAUDE"
	case host == "grok.com" || strings.HasSuffix(host, ".grok.com") ||
		host == "x.ai" || strings.HasSuffix(host, ".x.ai"):
		return "GROK"
	default:
		return ""
	}
}

// SanitizeLandingPath strips query strings and fragments so tokens/emails/PII never persist.
func SanitizeLandingPath(rawURL, rawPath string) string {
	candidate := strings.TrimSpace(rawPath)
	if candidate == "" {
		raw := strings.TrimSpace(rawURL)
		if raw != "" {
			if parsed, err := url.Parse(raw); err == nil {
				candidate = parsed.Path
			} else {
				candidate = raw
			}
		}
	}
	if idx := strings.IndexAny(candidate, "?#"); idx >= 0 {
		candidate = candidate[:idx]
	}
	candidate = strings.TrimSpace(candidate)
	if candidate == "" {
		return "/"
	}
	if !strings.HasPrefix(candidate, "/") {
		candidate = "/" + candidate
	}
	if len(candidate) > 256 {
		candidate = candidate[:256]
	}
	return candidate
}

// HashSession turns a session identifier into an irreversible 16-char hex digest.
func HashSession(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(trimmed))
	return hex.EncodeToString(sum[:8])
}

func normalizeDomain(raw string) string {
	trimmed := strings.TrimSpace(strings.ToLower(raw))
	if trimmed == "" {
		return ""
	}
	if strings.Contains(trimmed, "://") {
		if parsed, err := url.Parse(trimmed); err == nil {
			trimmed = parsed.Hostname()
		}
	}
	trimmed = strings.TrimPrefix(trimmed, "www.")
	if slash := strings.IndexByte(trimmed, '/'); slash >= 0 {
		trimmed = trimmed[:slash]
	}
	return strings.TrimSpace(trimmed)
}

func (s *Store) ensureConfigLocked(tenantID string) *SiteConfig {
	if existing, ok := s.configsByTenant[tenantID]; ok && existing != nil {
		return existing
	}
	now := s.nowFn()
	cfg := &SiteConfig{
		TenantID:  tenantID,
		SiteKey:   generateSiteKey(),
		CreatedAt: now,
		UpdatedAt: now,
	}
	s.configsByTenant[tenantID] = cfg
	s.tenantByKey[cfg.SiteKey] = tenantID
	return cfg
}

// GetOrCreateConfig returns (and persists) the tenant's pixel config and opaque key.
func (s *Store) GetOrCreateConfig(tenantID string) SiteConfig {
	s.ensureTenantHydrated(tenantID)
	s.mu.Lock()
	_, existed := s.configsByTenant[tenantID]
	cfg := s.ensureConfigLocked(tenantID)
	cp := *cfg
	if !existed {
		s.saveLocked()
	}
	s.mu.Unlock()
	if !existed {
		s.persistConfigPostgres(tenantID, cp)
	}
	return cp
}

// RotateKey replaces the tenant's opaque site key, invalidating the old key immediately.
func (s *Store) RotateKey(tenantID string) SiteConfig {
	s.ensureTenantHydrated(tenantID)
	s.mu.Lock()
	cfg := s.ensureConfigLocked(tenantID)
	delete(s.tenantByKey, cfg.SiteKey)
	cfg.SiteKey = generateSiteKey()
	cfg.UpdatedAt = s.nowFn()
	s.tenantByKey[cfg.SiteKey] = tenantID
	s.saveLocked()
	cp := *cfg
	s.mu.Unlock()
	s.persistConfigPostgres(tenantID, cp)
	return cp
}

// UpdateAllowedDomain updates the tenant's optional domain metadata.
func (s *Store) UpdateAllowedDomain(tenantID, domain string) SiteConfig {
	s.ensureTenantHydrated(tenantID)
	s.mu.Lock()
	cfg := s.ensureConfigLocked(tenantID)
	cfg.AllowedDomain = normalizeDomain(domain)
	cfg.UpdatedAt = s.nowFn()
	s.saveLocked()
	cp := *cfg
	s.mu.Unlock()
	s.persistConfigPostgres(tenantID, cp)
	return cp
}

// Ingest validates the site key + rate limit, classifies the referral, records the event,
// and appends an AssertedNode to the Knowledge Graph for attributed AI referrals.
func (s *Store) Ingest(ctx context.Context, req IngestRequest) (ReferralEvent, error) {
	key := strings.TrimSpace(req.Key)
	if key == "" {
		return ReferralEvent{}, ErrMissingKey
	}

	surface, confidence, refHost := ClassifyReferral(req.Referrer, req.UTMSource, req.UTMMedium)
	landingPath := SanitizeLandingPath(req.LandingURL, req.LandingPath)
	sessionHash := HashSession(req.SessionHash)
	utmSource := strings.TrimSpace(req.UTMSource)
	if len(utmSource) > 64 {
		utmSource = utmSource[:64]
	}
	utmMedium := strings.TrimSpace(req.UTMMedium)
	if len(utmMedium) > 64 {
		utmMedium = utmMedium[:64]
	}

	s.mu.Lock()
	tenantID, ok := s.tenantByKey[key]
	if !ok || tenantID == "" {
		s.mu.Unlock()
		return ReferralEvent{}, ErrInvalidKey
	}

	now := s.nowFn()
	cutoff := now.Add(-time.Minute)
	recent := s.rateByKey[key]
	pruned := recent[:0]
	for _, ts := range recent {
		if ts.After(cutoff) {
			pruned = append(pruned, ts)
		}
	}
	if len(pruned) >= s.maxEventsPerMinute {
		s.rateByKey[key] = pruned
		s.mu.Unlock()
		return ReferralEvent{}, ErrRateLimited
	}
	s.rateByKey[key] = append(pruned, now)

	ev := ReferralEvent{
		ID:           generateEventID(),
		TenantID:     tenantID,
		Surface:      surface,
		Confidence:   confidence,
		ReferrerHost: refHost,
		LandingPath:  landingPath,
		UTMSource:    utmSource,
		UTMMedium:    utmMedium,
		SessionHash:  sessionHash,
		ReceivedAt:   now,
		IsTest:       req.IsTest,
	}

	list := append(s.eventsByTenant[tenantID], ev)
	if len(list) > maxEventsPerTenant {
		list = list[len(list)-maxEventsPerTenant:]
	}
	s.eventsByTenant[tenantID] = list
	s.saveLocked()
	s.mu.Unlock()
	s.persistEventPostgres(ev, key)

	if surface != "UNATTRIBUTED" && s.kg != nil {
		ts := timestamppb.New(now)
		_ = s.kg.Append(ctx, &entityv1.AssertedNode{
			Id:         fmt.Sprintf("%s-pixel-%s", tenantID, ev.ID),
			TenantId:   tenantID,
			EntityType: entityv1.EntityType_ENTITY_TYPE_ANSWER_EVENT,
			ValidTime:  &entityv1.TimeInterval{Start: ts},
			TxTime:     &entityv1.TimeInterval{Start: ts},
			Provenance: &entityv1.ProvenanceRef{
				SourceType:  entityv1.ProvenanceSourceType_PROVENANCE_SOURCE_TYPE_CONNECTOR,
				SourceId:    ev.ID,
				ExtractedBy: "pixel.v1:" + surface,
				SignedAt:    ts,
			},
		})
	}

	return ev, nil
}

// Summary computes aggregated referral statistics for one tenant.
func (s *Store) Summary(tenantID string) Summary {
	s.ensureTenantHydrated(tenantID)
	s.mu.Lock()
	_, existed := s.configsByTenant[tenantID]
	cfg := s.ensureConfigLocked(tenantID)
	cfgCopy := *cfg
	rawEvents := append([]ReferralEvent(nil), s.eventsByTenant[tenantID]...)
	if !existed {
		s.saveLocked()
	}
	now := s.nowFn()
	s.mu.Unlock()
	if !existed {
		s.persistConfigPostgres(tenantID, cfgCopy)
	}

	bySurface := make(map[string]int, len(canonicalSurfaces))
	for _, surf := range canonicalSurfaces {
		bySurface[surf] = 0
	}

	pathCounts := make(map[string]int)
	uniqueSessions := make(map[string]struct{})
	dailyMap := make(map[string]*DailyBucket, 14)
	for i := 13; i >= 0; i-- {
		day := now.AddDate(0, 0, -i).Format("2006-01-02")
		dailyMap[day] = &DailyBucket{Date: day}
	}

	var totalAI, highCount, medCount, unattrCount int
	var lastEventAt time.Time

	for _, ev := range rawEvents {
		if ev.ReceivedAt.After(lastEventAt) {
			lastEventAt = ev.ReceivedAt
		}
		if ev.SessionHash != "" {
			uniqueSessions[ev.SessionHash] = struct{}{}
		}
		dayKey := ev.ReceivedAt.UTC().Format("2006-01-02")
		bucket := dailyMap[dayKey]

		if ev.Surface == "UNATTRIBUTED" {
			unattrCount++
			if bucket != nil {
				bucket.Unattributed++
			}
			continue
		}

		totalAI++
		bySurface[ev.Surface]++
		pathCounts[ev.LandingPath]++
		if ev.Confidence == "HIGH" {
			highCount++
		} else if ev.Confidence == "MEDIUM" {
			medCount++
		}
		if bucket != nil {
			bucket.AIReferrals++
		}
	}

	dailySeries := make([]DailyBucket, 0, 14)
	for i := 13; i >= 0; i-- {
		day := now.AddDate(0, 0, -i).Format("2006-01-02")
		dailySeries = append(dailySeries, *dailyMap[day])
	}

	topPaths := make([]PathCount, 0, len(pathCounts))
	for p, cnt := range pathCounts {
		topPaths = append(topPaths, PathCount{Path: p, Count: cnt})
	}
	sort.Slice(topPaths, func(i, j int) bool {
		if topPaths[i].Count != topPaths[j].Count {
			return topPaths[i].Count > topPaths[j].Count
		}
		return topPaths[i].Path < topPaths[j].Path
	})
	if len(topPaths) > 8 {
		topPaths = topPaths[:8]
	}

	recent := make([]ReferralEvent, 0, minInt(len(rawEvents), 25))
	for i := len(rawEvents) - 1; i >= 0 && len(recent) < 25; i-- {
		recent = append(recent, rawEvents[i])
	}

	out := Summary{
		SiteKey:               cfgCopy.SiteKey,
		AllowedDomain:         cfgCopy.AllowedDomain,
		TotalEvents:           len(rawEvents),
		TotalAIReferrals:      totalAI,
		HighConfidenceCount:   highCount,
		MediumConfidenceCount: medCount,
		UnattributedCount:     unattrCount,
		UniqueSessions:        len(uniqueSessions),
		Verified:              totalAI > 0,
		BySurface:             bySurface,
		DailySeries:           dailySeries,
		TopLandingPaths:       topPaths,
		RecentEvents:          recent,
		CandorNotice:          candorDisclosureText,
	}
	if !lastEventAt.IsZero() {
		out.LastEventAt = lastEventAt.UTC().Format(time.RFC3339)
	}
	return out
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func (s *Store) loadLocked() {
	if s.persistPath == "" {
		return
	}
	raw, err := os.ReadFile(s.persistPath)
	if err != nil {
		return
	}
	var state persistedState
	if err := json.Unmarshal(raw, &state); err != nil {
		return
	}
	for tenantID, cfg := range state.Configs {
		if cfg != nil && cfg.SiteKey != "" {
			s.configsByTenant[tenantID] = cfg
			s.tenantByKey[cfg.SiteKey] = tenantID
		}
	}
	for tenantID, list := range state.Events {
		if len(list) > maxEventsPerTenant {
			list = list[len(list)-maxEventsPerTenant:]
		}
		s.eventsByTenant[tenantID] = list
	}
}

func (s *Store) saveLocked() {
	if s.persistPath == "" {
		return
	}
	state := persistedState{
		Configs: s.configsByTenant,
		Events:  s.eventsByTenant,
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(s.persistPath), 0o755)
	_ = os.WriteFile(s.persistPath, data, 0o600)
}
