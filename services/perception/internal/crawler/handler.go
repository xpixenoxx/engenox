// internal/crawler/handler.go — HTTP handler exposing POST /v1/crawl (both standard JSON and real-time NDJSON streaming)
// with trusted X-Tenant-Id enforcement.

package crawler

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

// NewHTTPHandler serves POST /v1/crawl requests backed by Engine.
// When req.Stream is true (or Accept includes application/x-ndjson), CrawlProgressEvent lines
// are flushed in real time as each stage and page completes.
func NewHTTPHandler(engine *Engine) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}

		tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
		if tenantID == "" {
			writeJSONError(w, http.StatusUnauthorized, "missing X-Tenant-Id header")
			return
		}

		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		var req CrawlRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid JSON request body")
			return
		}

		// Validate target URL upfront so invalid schemes or SSRF targets always return HTTP 400 JSON
		if _, err := ValidateTargetURL(req.URL, engine.cfg.AllowPrivateIPs); err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}

		wantsStream := req.Stream || strings.Contains(strings.ToLower(r.Header.Get("Accept")), "application/x-ndjson")
		if wantsStream {
			rc := http.NewResponseController(w)
			_ = rc.SetWriteDeadline(time.Time{})

			w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
			w.Header().Set("Cache-Control", "no-cache, no-transform")
			w.Header().Set("X-Accel-Buffering", "no")
			w.WriteHeader(http.StatusOK)

			flusher, _ := w.(http.Flusher)
			enc := json.NewEncoder(w)
			if _, err := engine.CrawlWithProgress(r.Context(), tenantID, req, func(ev CrawlProgressEvent) {
				_ = enc.Encode(ev)
				if flusher != nil {
					flusher.Flush()
				}
			}); err != nil {
				_ = enc.Encode(CrawlProgressEvent{
					Phase: "error",
					Error: err.Error(),
				})
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}

		report, err := engine.Crawl(r.Context(), tenantID, req)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(report)
	})
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
