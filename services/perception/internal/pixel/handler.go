package pixel

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

func setCORSHeaders(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func requireTenantHeader(w http.ResponseWriter, r *http.Request) (string, bool) {
	tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
	if tenantID == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error": "missing trusted X-Tenant-Id header",
		})
		return "", false
	}
	return tenantID, true
}

// EventsHandler handles public POST/OPTIONS /v1/pixel/events beacons keyed by opaque SiteKey.
func (s *Store) EventsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setCORSHeaders(w)
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST, OPTIONS")
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}

		var req IngestRequest
		dec := json.NewDecoder(io.LimitReader(r.Body, 16*1024))
		if err := dec.Decode(&req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid pixel JSON payload"})
			return
		}

		ev, err := s.Ingest(r.Context(), req)
		if err != nil {
			switch {
			case errors.Is(err, ErrMissingKey):
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			case errors.Is(err, ErrInvalidKey):
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": err.Error()})
			case errors.Is(err, ErrRateLimited):
				writeJSON(w, http.StatusTooManyRequests, map[string]string{"error": err.Error()})
			default:
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			}
			return
		}

		writeJSON(w, http.StatusAccepted, map[string]any{
			"accepted":    true,
			"eventId":     ev.ID,
			"surface":     ev.Surface,
			"confidence":  ev.Confidence,
			"landingPath": ev.LandingPath,
		})
	})
}

// ConfigHandler handles authenticated GET/POST /v1/pixel/config for site key management.
func (s *Store) ConfigHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tenantID, ok := requireTenantHeader(w, r)
		if !ok {
			return
		}

		switch r.Method {
		case http.MethodGet:
			cfg := s.GetOrCreateConfig(tenantID)
			writeJSON(w, http.StatusOK, cfg)
		case http.MethodPost:
			var body struct {
				Action        string `json:"action"`
				AllowedDomain string `json:"allowedDomain"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON request body"})
				return
			}
			if strings.EqualFold(strings.TrimSpace(body.Action), "rotate") {
				cfg := s.RotateKey(tenantID)
				writeJSON(w, http.StatusOK, cfg)
				return
			}
			cfg := s.UpdateAllowedDomain(tenantID, body.AllowedDomain)
			writeJSON(w, http.StatusOK, cfg)
		default:
			w.Header().Set("Allow", "GET, POST")
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		}
	})
}

// SummaryHandler handles authenticated GET /v1/pixel/summary for tenant analytics.
func (s *Store) SummaryHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tenantID, ok := requireTenantHeader(w, r)
		if !ok {
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}
		writeJSON(w, http.StatusOK, s.Summary(tenantID))
	})
}
