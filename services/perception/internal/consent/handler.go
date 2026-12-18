// internal/consent/handler.go — Authenticated HTTP handler for GET/POST /v1/consent.
// Allows reading per-surface Consent Ledger state and granting or revoking probe consent.

package consent

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
)

type surfaceConsentView struct {
	Surface      string `json:"surface"`
	Status       string `json:"status"`
	Strategy     string `json:"strategy"`
	Jurisdiction string `json:"jurisdiction,omitempty"`
	GrantedAt    string `json:"grantedAt,omitempty"`
	RevokedAt    string `json:"revokedAt,omitempty"`
}

type consentPostRequest struct {
	Kind         string `json:"kind,omitempty"` // ""|"surface" | "purpose" | "dsr" | "dsr_status"
	Surface      string `json:"surface"`
	Action       string `json:"action"` // "grant" | "revoke"
	Strategy     string `json:"strategy,omitempty"`
	Jurisdiction string `json:"jurisdiction,omitempty"`
	PurposeID    string `json:"purposeId,omitempty"`
	Granted      *bool  `json:"granted,omitempty"`
	Type         string `json:"type,omitempty"`
	Details      string `json:"details,omitempty"`
	DsrID        string `json:"dsrId,omitempty"`
	Status       string `json:"status,omitempty"`
}

var canonicalConsentSurfaces = []struct {
	name    string
	surface entityv1.Surface
}{
	{"CHATGPT", entityv1.Surface_SURFACE_CHATGPT},
	{"PERPLEXITY", entityv1.Surface_SURFACE_PERPLEXITY},
	{"GEMINI", entityv1.Surface_SURFACE_GEMINI},
	{"CLAUDE", entityv1.Surface_SURFACE_CLAUDE},
	{"GROK", entityv1.Surface_SURFACE_GROK},
}

func parseConsentSurface(raw string) (string, entityv1.Surface, bool) {
	cleaned := strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(raw)), "SURFACE_")
	for _, s := range canonicalConsentSurfaces {
		if s.name == cleaned {
			return s.name, s.surface, true
		}
	}
	return "", entityv1.Surface_SURFACE_UNSPECIFIED, false
}

func parseIdentificationStrategy(raw string) entityv1.IdentificationStrategy {
	cleaned := strings.TrimPrefix(strings.ToUpper(strings.TrimSpace(raw)), "IDENTIFICATION_STRATEGY_")
	switch cleaned {
	case "QUASI_EXPERIMENTAL":
		return entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_QUASI_EXPERIMENTAL
	case "OBSERVATIONAL":
		return entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL
	default:
		return entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE
	}
}

// StrategyShortName converts IdentificationStrategy enum to a clean label.
func StrategyShortName(strategy entityv1.IdentificationStrategy) string {
	switch strategy {
	case entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_RCT_ELIGIBLE:
		return "RCT_ELIGIBLE"
	case entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_QUASI_EXPERIMENTAL:
		return "QUASI_EXPERIMENTAL"
	case entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL:
		return "OBSERVATIONAL"
	default:
		return "OBSERVATIONAL"
	}
}

func buildConsentSurfaceView(ledger *ConsentLedger, tenantID, name string, surface entityv1.Surface) surfaceConsentView {
	status := ledger.GetStatus(tenantID, surface)
	strategy := StrategyShortName(entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL)
	if status == ConsentStatusGranted {
		if strat, ok := ledger.GetConsentStrategy(tenantID, surface); ok {
			strategy = StrategyShortName(strat)
		}
	}

	view := surfaceConsentView{
		Surface:  name,
		Status:   string(status),
		Strategy: strategy,
	}
	if rec, ok := ledger.LatestRecord(tenantID, surface); ok {
		view.Jurisdiction = rec.Jurisdiction
		if !rec.GrantedAt.IsZero() {
			view.GrantedAt = rec.GrantedAt.UTC().Format(time.RFC3339)
		}
		if rec.RevokedAt != nil && !rec.RevokedAt.IsZero() {
			view.RevokedAt = rec.RevokedAt.UTC().Format(time.RFC3339)
		}
	}
	return view
}

// NewHTTPHandler serves GET /v1/consent and POST /v1/consent scoped to X-Tenant-Id.
func NewHTTPHandler(ledger *ConsentLedger) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tenantID := strings.TrimSpace(req.Header.Get("X-Tenant-Id"))
		if tenantID == "" {
			writeConsentJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "missing trusted X-Tenant-Id header",
			})
			return
		}

		switch req.Method {
		case http.MethodGet:
			views := make([]surfaceConsentView, 0, len(canonicalConsentSurfaces))
			for _, s := range canonicalConsentSurfaces {
				views = append(views, buildConsentSurfaceView(ledger, tenantID, s.name, s.surface))
			}
			writeConsentJSON(w, http.StatusOK, map[string]any{
				"tenantId": tenantID,
				"surfaces": views,
				"purposes": ledger.ListPurposes(tenantID),
				"records":  ledger.ListAuditRecords(tenantID),
				"dsrs":     ledger.ListDSRs(tenantID),
			})

		case http.MethodPost:
			var body consentPostRequest
			if err := json.NewDecoder(http.MaxBytesReader(w, req.Body, 16<<10)).Decode(&body); err != nil {
				writeConsentJSON(w, http.StatusBadRequest, map[string]string{
					"error": fmt.Sprintf("invalid JSON request body: %v", err),
				})
				return
			}

			kind := strings.ToLower(strings.TrimSpace(body.Kind))
			switch kind {
			case "purpose":
				purposeID := strings.TrimSpace(body.PurposeID)
				if purposeID == "" || body.Granted == nil {
					writeConsentJSON(w, http.StatusBadRequest, map[string]string{
						"error": "purposeId and boolean granted are required for kind=purpose",
					})
					return
				}
				updated, err := ledger.SetPurposeConsent(tenantID, purposeID, *body.Granted, strings.TrimSpace(body.Jurisdiction))
				if err != nil {
					writeConsentJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
					return
				}
				writeConsentJSON(w, http.StatusOK, map[string]any{
					"tenantId": tenantID,
					"purpose":  updated,
					"purposes": ledger.ListPurposes(tenantID),
					"records":  ledger.ListAuditRecords(tenantID),
				})
				return

			case "dsr":
				dsrType := strings.ToUpper(strings.TrimSpace(body.Type))
				details := strings.TrimSpace(body.Details)
				created, err := ledger.SubmitDSR(tenantID, dsrType, details)
				if err != nil {
					writeConsentJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
					return
				}
				writeConsentJSON(w, http.StatusOK, map[string]any{
					"tenantId": tenantID,
					"dsr":      created,
					"dsrs":     ledger.ListDSRs(tenantID),
				})
				return

			case "dsr_status":
				dsrID := strings.TrimSpace(body.DsrID)
				status := strings.ToUpper(strings.TrimSpace(body.Status))
				updated, err := ledger.UpdateDSRStatus(tenantID, dsrID, status)
				if err != nil {
					writeConsentJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
					return
				}
				writeConsentJSON(w, http.StatusOK, map[string]any{
					"tenantId": tenantID,
					"dsr":      updated,
					"dsrs":     ledger.ListDSRs(tenantID),
				})
				return
			}

			name, surface, ok := parseConsentSurface(body.Surface)
			if !ok {
				writeConsentJSON(w, http.StatusBadRequest, map[string]string{
					"error": "invalid surface (expected CHATGPT, PERPLEXITY, GEMINI, CLAUDE, or GROK)",
				})
				return
			}

			action := strings.ToLower(strings.TrimSpace(body.Action))
			switch action {
			case "grant":
				strat := parseIdentificationStrategy(body.Strategy)
				jurisdiction := strings.TrimSpace(body.Jurisdiction)
				if jurisdiction == "" {
					jurisdiction = "LOCAL"
				}
				ledger.RecordConsent(tenantID, surface, strat, jurisdiction)
			case "revoke":
				if ledger.GetStatus(tenantID, surface) == ConsentStatusAbsent {
					ledger.RecordConsent(tenantID, surface, entityv1.IdentificationStrategy_IDENTIFICATION_STRATEGY_OBSERVATIONAL, "LOCAL")
				}
				ledger.RevokeConsent(tenantID, surface)
			default:
				writeConsentJSON(w, http.StatusBadRequest, map[string]string{
					"error": "invalid action (expected \"grant\" or \"revoke\")",
				})
				return
			}

			updated := buildConsentSurfaceView(ledger, tenantID, name, surface)
			writeConsentJSON(w, http.StatusOK, map[string]any{
				"tenantId": tenantID,
				"surface":  updated,
				"records":  ledger.ListAuditRecords(tenantID),
			})

		default:
			w.Header().Set("Allow", "GET, POST")
			writeConsentJSON(w, http.StatusMethodNotAllowed, map[string]string{
				"error": "method not allowed; use GET or POST /v1/consent",
			})
		}
	})
}

func writeConsentJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
