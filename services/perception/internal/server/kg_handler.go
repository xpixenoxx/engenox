// internal/server/kg_handler.go — Authenticated HTTP handler for GET /v1/kg/assertions.
// Exposes bi-temporal Truth Spine snapshots (valid_time + tx_time) with point-in-time asOf filtering.

package server

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	engkg "github.com/engenox/kg"
)

type kgAssertionView struct {
	Kind           string  `json:"kind"` // "AssertedNode" | "SurfaceAssertion"
	ID             string  `json:"id"`
	EntityType     string  `json:"entityType,omitempty"`
	Surface        string  `json:"surface,omitempty"`
	QueryID        string  `json:"queryId,omitempty"`
	ValidTimeStart string  `json:"validTimeStart,omitempty"`
	ValidTimeEnd   string  `json:"validTimeEnd,omitempty"`
	TxTimeStart    string  `json:"txTimeStart,omitempty"`
	ExtractedBy    string  `json:"extractedBy,omitempty"`
	ReverifiedBy   string  `json:"reverifiedBy,omitempty"`
	SourceID       string  `json:"sourceId,omitempty"`
	MentionProb    float64 `json:"mentionProb,omitempty"`
	SampleCount    uint32  `json:"sampleCount,omitempty"`
}

func parseTimeParam(raw string) (int64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	if n, err := strconv.ParseInt(trimmed, 10, 64); err == nil {
		return n, true
	}
	if ts, err := time.Parse(time.RFC3339, trimmed); err == nil {
		return ts.Unix(), true
	}
	return 0, false
}

// NewKGAssertionsHTTPHandler serves GET /v1/kg/assertions scoped by X-Tenant-Id.
func NewKGAssertionsHTTPHandler(store engkg.AssertionStore) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tenantID := strings.TrimSpace(req.Header.Get("X-Tenant-Id"))
		if tenantID == "" {
			writeKGJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "missing trusted X-Tenant-Id header",
			})
			return
		}
		if req.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			writeKGJSON(w, http.StatusMethodNotAllowed, map[string]string{
				"error": "method not allowed; use GET /v1/kg/assertions",
			})
			return
		}

		q := req.URL.Query()
		entityID := strings.TrimSpace(q.Get("entityId"))
		validFrom := int64(0)
		validTo := int64(253402300799) // 9999-12-31T23:59:59Z safe upper bound for Postgres timestamptz
		if v, ok := parseTimeParam(q.Get("validFrom")); ok {
			validFrom = v
		}
		if v, ok := parseTimeParam(q.Get("validTo")); ok {
			validTo = v
		}
		var asOfUnix int64
		hasAsOf := false
		asOfLabel := ""
		if v, ok := parseTimeParam(q.Get("asOf")); ok {
			asOfUnix = v
			hasAsOf = true
			asOfLabel = time.Unix(v, 0).UTC().Format(time.RFC3339)
		}

		rawNodes, err := store.ReadAssertions(req.Context(), tenantID, entityID, validFrom, validTo)
		if err != nil {
			writeKGJSON(w, http.StatusInternalServerError, map[string]string{
				"error": err.Error(),
			})
			return
		}

		views := make([]kgAssertionView, 0, len(rawNodes))
		for _, item := range rawNodes {
			switch n := item.(type) {
			case *entityv1.AssertedNode:
				if hasAsOf && n.TxTime != nil && n.TxTime.Start != nil {
					if n.TxTime.Start.AsTime().Unix() > asOfUnix {
						continue
					}
				}
				view := kgAssertionView{
					Kind:       "AssertedNode",
					ID:         n.Id,
					EntityType: n.EntityType.String(),
				}
				if n.ValidTime != nil {
					if n.ValidTime.Start != nil {
						view.ValidTimeStart = n.ValidTime.Start.AsTime().UTC().Format(time.RFC3339)
					}
					if n.ValidTime.End != nil {
						view.ValidTimeEnd = n.ValidTime.End.AsTime().UTC().Format(time.RFC3339)
					}
				}
				if n.TxTime != nil && n.TxTime.Start != nil {
					view.TxTimeStart = n.TxTime.Start.AsTime().UTC().Format(time.RFC3339)
				}
				if n.Provenance != nil {
					view.ExtractedBy = n.Provenance.ExtractedBy
					view.ReverifiedBy = n.Provenance.ReverifiedBy
					view.SourceID = n.Provenance.SourceId
				}
				views = append(views, view)

			case *entityv1.SurfaceAssertion:
				view := kgAssertionView{
					Kind:        "SurfaceAssertion",
					ID:          n.EntityId,
					Surface:     n.Surface.String(),
					QueryID:     n.QueryId,
					SampleCount: n.SampleCount,
				}
				if n.ValidTime != nil {
					if n.ValidTime.Start != nil {
						view.ValidTimeStart = n.ValidTime.Start.AsTime().UTC().Format(time.RFC3339)
					}
					if n.ValidTime.End != nil {
						view.ValidTimeEnd = n.ValidTime.End.AsTime().UTC().Format(time.RFC3339)
					}
				}
				if n.MentionProb != nil {
					view.MentionProb = n.MentionProb.Mean
					if view.SampleCount == 0 {
						view.SampleCount = n.MentionProb.SampleCount
					}
				}
				views = append(views, view)
			}
		}

		writeKGJSON(w, http.StatusOK, map[string]any{
			"tenantId":   tenantID,
			"count":      len(views),
			"asOf":       asOfLabel,
			"assertions": views,
		})
	})
}

func writeKGJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// NewKGBrandCardHTTPHandler serves GET/PUT /v1/kg/brand-card scoped by X-Tenant-Id.
func NewKGBrandCardHTTPHandler(repo *engkg.EntityRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tenantID := strings.TrimSpace(req.Header.Get("X-Tenant-Id"))
		if tenantID == "" {
			writeKGJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "missing trusted X-Tenant-Id header",
			})
			return
		}

		switch req.Method {
		case http.MethodGet:
			card, exists := repo.GetBrandCard(tenantID)
			if !exists {
				writeKGJSON(w, http.StatusOK, map[string]any{
					"tenantId":  tenantID,
					"exists":    false,
					"brandCard": nil,
				})
				return
			}
			writeKGJSON(w, http.StatusOK, map[string]any{
				"tenantId":  tenantID,
				"exists":    true,
				"brandCard": card,
				"kgNodeId":  card.KGNodeID,
				"updatedAt": card.UpdatedAt,
			})

		case http.MethodPut:
			req.Body = http.MaxBytesReader(w, req.Body, 128<<10)
			var body engkg.BrandCardRecord
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				writeKGJSON(w, http.StatusBadRequest, map[string]string{
					"error": "invalid JSON request body",
				})
				return
			}
			saved, queryNodeIDs, err := repo.SaveBrandCard(req.Context(), tenantID, body)
			if err != nil {
				writeKGJSON(w, http.StatusBadRequest, map[string]string{
					"error": err.Error(),
				})
				return
			}
			writeKGJSON(w, http.StatusOK, map[string]any{
				"tenantId":          tenantID,
				"exists":            true,
				"brandCard":         saved,
				"kgNodeId":          saved.KGNodeID,
				"buyerQueryNodeIds": queryNodeIDs,
				"updatedAt":         saved.UpdatedAt,
			})

		default:
			w.Header().Set("Allow", "GET, PUT")
			writeKGJSON(w, http.StatusMethodNotAllowed, map[string]string{
				"error": "method not allowed; use GET or PUT /v1/kg/brand-card",
			})
		}
	})
}

// NewKGCompetitorsHTTPHandler serves GET/PUT /v1/kg/competitors scoped by X-Tenant-Id.
func NewKGCompetitorsHTTPHandler(repo *engkg.EntityRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		tenantID := strings.TrimSpace(req.Header.Get("X-Tenant-Id"))
		if tenantID == "" {
			writeKGJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "missing trusted X-Tenant-Id header",
			})
			return
		}

		switch req.Method {
		case http.MethodGet:
			state := repo.GetCompetitorState(tenantID)
			writeKGJSON(w, http.StatusOK, map[string]any{
				"tenantId":    tenantID,
				"competitors": state.Competitors,
				"benchmarks":  state.Benchmarks,
				"headToHead":  state.HeadToHead,
				"trajectory":  state.Trajectory,
				"updatedAt":   state.UpdatedAt,
			})

		case http.MethodPut:
			req.Body = http.MaxBytesReader(w, req.Body, 512<<10)
			var patch engkg.CompetitorStatePatch
			if err := json.NewDecoder(req.Body).Decode(&patch); err != nil {
				writeKGJSON(w, http.StatusBadRequest, map[string]string{
					"error": "invalid JSON request body",
				})
				return
			}
			state, err := repo.UpdateCompetitorState(req.Context(), tenantID, patch)
			if err != nil {
				writeKGJSON(w, http.StatusBadRequest, map[string]string{
					"error": err.Error(),
				})
				return
			}
			writeKGJSON(w, http.StatusOK, map[string]any{
				"tenantId":    tenantID,
				"competitors": state.Competitors,
				"benchmarks":  state.Benchmarks,
				"headToHead":  state.HeadToHead,
				"trajectory":  state.Trajectory,
				"updatedAt":   state.UpdatedAt,
			})

		default:
			w.Header().Set("Allow", "GET, PUT")
			writeKGJSON(w, http.StatusMethodNotAllowed, map[string]string{
				"error": "method not allowed; use GET or PUT /v1/kg/competitors",
			})
		}
	})
}
