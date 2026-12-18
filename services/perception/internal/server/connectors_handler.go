// internal/server/connectors_handler.go — Authenticated REST handlers for MVP connectors
// (GSC, GA4, CMS, Git) and signed connector webhooks-in.

package server

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"

	"github.com/engenox/perception/internal/connector"
)

// ConnectorsHandler serves:
//   GET    /v1/connectors
//   POST   /v1/connectors/{connector}/config
//   DELETE /v1/connectors/{connector}/config
//   POST   /v1/connectors/{connector}/sync
//   POST   /v1/connectors/{connector}/webhook
func (s *perceptionServer) ConnectorsHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		trimmed := strings.Trim(strings.TrimPrefix(r.URL.Path, "/v1/connectors"), "/")
		if trimmed == "" {
			if r.Method != http.MethodGet {
				writeKGJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
				return
			}
			tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
			if tenantID == "" {
				writeKGJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing trusted X-Tenant-Id header"})
				return
			}
			items := s.connectorStore.ListForTenant(r.Context(), tenantID)
			writeKGJSON(w, http.StatusOK, map[string]any{
				"tenantId":   tenantID,
				"connectors": items,
			})
			return
		}

		parts := strings.Split(trimmed, "/")
		if len(parts) != 2 {
			writeKGJSON(w, http.StatusNotFound, map[string]string{"error": "expected /v1/connectors/{connector}/{config|sync|webhook}"})
			return
		}
		cType := connector.ConnectorType(strings.ToLower(strings.TrimSpace(parts[0])))
		action := strings.ToLower(strings.TrimSpace(parts[1]))
		if !connector.IsMVPConnector(cType) {
			writeKGJSON(w, http.StatusBadRequest, map[string]string{"error": "unsupported connector; expected gsc, ga4, cms, or git"})
			return
		}

		switch action {
		case "config":
			s.handleConnectorConfig(w, r, cType)
		case "sync":
			s.handleConnectorSync(w, r, cType)
		case "webhook":
			s.handleConnectorWebhook(w, r, cType)
		default:
			writeKGJSON(w, http.StatusNotFound, map[string]string{"error": "unknown connector action"})
		}
	})
}

func (s *perceptionServer) handleConnectorConfig(w http.ResponseWriter, r *http.Request, cType connector.ConnectorType) {
	tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
	if tenantID == "" {
		writeKGJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing trusted X-Tenant-Id header"})
		return
	}

	switch r.Method {
	case http.MethodGet:
		rec := s.connectorStore.Get(r.Context(), tenantID, cType)
		writeKGJSON(w, http.StatusOK, map[string]any{"connector": rec})

	case http.MethodPost:
		var input connector.TenantConnectorSaveInput
		if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&input); err != nil {
			writeKGJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON body"})
			return
		}
		if err := validateConnectorInput(cType, input); err != nil {
			writeKGJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}

		var syncResp *connector.Response
		var syncErr error
		if !input.SkipVerify {
			conn, ok := s.connectorReg.Get(cType)
			if ok {
				filters := buildFiltersFromInput(input)
				if existingFilters, _ := s.connectorStore.RuntimeFilters(r.Context(), tenantID, cType); len(existingFilters) > 0 {
					if filters["access_token"] == "" && existingFilters["access_token"] != "" {
						filters["access_token"] = existingFilters["access_token"]
					}
				}
				if acqErr := s.connectorReg.Acquire(r.Context(), cType); acqErr != nil {
					syncErr = acqErr
				} else {
					res, fErr := conn.Fetch(r.Context(), connector.Request{
						TenantID: tenantID,
						Filters:  filters,
					})
					syncResp = &res
					syncErr = fErr
				}
			}
		}

		rec, err := s.connectorStore.Save(r.Context(), tenantID, cType, input, syncResp, syncErr)
		if err != nil {
			writeKGJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		if syncErr != nil {
			writeKGJSON(w, http.StatusBadGateway, map[string]any{
				"error":     syncErr.Error(),
				"connector": rec,
			})
			return
		}
		writeKGJSON(w, http.StatusOK, map[string]any{
			"connector": rec,
			"response":  syncResp,
		})

	case http.MethodDelete:
		if err := s.connectorStore.Delete(r.Context(), tenantID, cType); err != nil {
			writeKGJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		writeKGJSON(w, http.StatusOK, map[string]any{
			"deleted":   true,
			"connector": s.connectorStore.Get(r.Context(), tenantID, cType),
		})

	default:
		writeKGJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
	}
}

func (s *perceptionServer) handleConnectorSync(w http.ResponseWriter, r *http.Request, cType connector.ConnectorType) {
	if r.Method != http.MethodPost {
		writeKGJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}
	tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
	if tenantID == "" {
		writeKGJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing trusted X-Tenant-Id header"})
		return
	}

	conn, ok := s.connectorReg.Get(cType)
	if !ok {
		writeKGJSON(w, http.StatusNotFound, map[string]string{"error": "connector not registered"})
		return
	}

	filters, configured := s.connectorStore.RuntimeFilters(r.Context(), tenantID, cType)
	if err := s.connectorReg.Acquire(r.Context(), cType); err != nil {
		writeKGJSON(w, http.StatusTooManyRequests, map[string]string{"error": err.Error()})
		return
	}

	resp, fetchErr := conn.Fetch(r.Context(), connector.Request{
		TenantID: tenantID,
		Filters:  filters,
	})
	var updated *connector.TenantConnectorRecord
	if configured {
		updated, _ = s.connectorStore.RecordSync(r.Context(), tenantID, cType, &resp, fetchErr)
	} else {
		updated = s.connectorStore.Get(r.Context(), tenantID, cType)
	}

	if fetchErr != nil {
		writeKGJSON(w, http.StatusBadGateway, map[string]any{
			"error":     fetchErr.Error(),
			"connector": updated,
			"response":  resp,
		})
		return
	}
	writeKGJSON(w, http.StatusOK, map[string]any{
		"connector": updated,
		"response":  resp,
	})
}

func (s *perceptionServer) handleConnectorWebhook(w http.ResponseWriter, r *http.Request, cType connector.ConnectorType) {
	if r.Method != http.MethodPost {
		writeKGJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
		return
	}

	tenantID := strings.TrimSpace(r.Header.Get("X-Tenant-Id"))
	if tenantID == "" {
		tenantID = strings.TrimSpace(r.URL.Query().Get("tenantId"))
	}
	if tenantID == "" {
		writeKGJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing tenant identifier (X-Tenant-Id or ?tenantId=)"})
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 512*1024))
	if err != nil {
		writeKGJSON(w, http.StatusBadRequest, map[string]string{"error": "failed to read webhook body"})
		return
	}

	secret := s.connectorStore.WebhookSecret(tenantID, cType)
	if secret == "" {
		secret = strings.TrimSpace(os.Getenv("CONNECTOR_WEBHOOK_SECRET"))
	}
	sigHeader := r.Header.Get("X-Engenox-Signature-256")
	if strings.TrimSpace(sigHeader) == "" {
		sigHeader = r.Header.Get("X-Hub-Signature-256")
	}
	if !connector.VerifyWebhookSignature(secret, sigHeader, rawBody) {
		writeKGJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid or missing connector HMAC signature"})
		return
	}

	if _, err := connector.ValidateWebhookPayload(cType, rawBody); err != nil {
		writeKGJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	count := s.connectorStore.IncrementWebhook(r.Context(), tenantID, cType)
	writeKGJSON(w, http.StatusAccepted, map[string]any{
		"accepted":     true,
		"connector":    cType,
		"tenantId":     tenantID,
		"webhookCount": count,
	})
}

func validateConnectorInput(cType connector.ConnectorType, input connector.TenantConnectorSaveInput) error {
	switch cType {
	case connector.TypeGSC:
		if strings.TrimSpace(input.SiteURL) == "" {
			return jsonFieldError("siteUrl is required for Google Search Console (e.g., https://example.com or sc-domain:example.com)")
		}
	case connector.TypeGA4:
		if strings.TrimSpace(input.PropertyID) == "" {
			return jsonFieldError("propertyId is required for Google Analytics 4 (e.g., 123456789)")
		}
	case connector.TypeCMS:
		provider := strings.ToLower(strings.TrimSpace(input.Provider))
		if strings.TrimSpace(input.BaseURL) == "" && provider != "contentful" {
			return jsonFieldError("baseUrl is required for CMS connector (or spaceId for Contentful)")
		}
		if provider == "contentful" && strings.TrimSpace(input.SpaceID) == "" {
			return jsonFieldError("spaceId is required for Contentful CMS")
		}
	case connector.TypeGit:
		parts := strings.Split(strings.TrimSpace(input.Repo), "/")
		if len(parts) != 2 || strings.TrimSpace(parts[0]) == "" || strings.TrimSpace(parts[1]) == "" {
			return jsonFieldError("repo must be in owner/repo format for Git connector")
		}
	}
	return nil
}

type validationError string

func (e validationError) Error() string { return string(e) }

func jsonFieldError(msg string) error { return validationError(msg) }

func buildFiltersFromInput(input connector.TenantConnectorSaveInput) map[string]string {
	filters := map[string]string{}
	if v := strings.TrimSpace(input.SiteURL); v != "" {
		filters["site_url"] = v
	}
	if v := strings.TrimSpace(input.PropertyID); v != "" {
		filters["property_id"] = v
	}
	if v := strings.TrimSpace(input.Provider); v != "" {
		filters["provider"] = v
	}
	if v := strings.TrimSpace(input.BaseURL); v != "" {
		filters["base_url"] = v
	}
	if v := strings.TrimSpace(input.SpaceID); v != "" {
		filters["space_id"] = v
	}
	if v := strings.TrimSpace(input.Environment); v != "" {
		filters["environment"] = v
	}
	if v := strings.TrimSpace(input.Dataset); v != "" {
		filters["dataset"] = v
	}
	if v := strings.TrimSpace(input.Repo); v != "" {
		filters["repo"] = v
	}
	if v := strings.TrimSpace(input.AccessToken); v != "" {
		filters["access_token"] = v
	}
	return filters
}
