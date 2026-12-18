// internal/connector/webhook.go — HMAC-SHA256 signature verification and strict payload type boundary
// for inbound connector webhooks (POST /v1/connectors/{connector}/webhook per 18_API_SPECIFICATION.md).

package connector

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// VerifyWebhookSignature validates an HMAC-SHA256 signature header against the raw request body
// using constant-time comparison. Accepts either `sha256=<hex>` or raw `<hex>`.
func VerifyWebhookSignature(secret, sigHeader string, body []byte) bool {
	trimmedSecret := strings.TrimSpace(secret)
	trimmedSig := strings.TrimSpace(sigHeader)
	if trimmedSecret == "" || trimmedSig == "" {
		return false
	}

	if strings.HasPrefix(strings.ToLower(trimmedSig), "sha256=") {
		trimmedSig = trimmedSig[len("sha256="):]
	}
	receivedMAC, err := hex.DecodeString(strings.TrimSpace(trimmedSig))
	if err != nil || len(receivedMAC) != sha256.Size {
		return false
	}

	mac := hmac.New(sha256.New, []byte(trimmedSecret))
	mac.Write(body)
	expectedMAC := mac.Sum(nil)
	return hmac.Equal(expectedMAC, receivedMAC)
}

// ValidateWebhookPayload enforces the connector type boundary: malformed JSON, empty objects,
// or payloads lacking connector-relevant fields are rejected cleanly with an explicit error.
func ValidateWebhookPayload(cType ConnectorType, raw []byte) (map[string]any, error) {
	if !IsMVPConnector(cType) {
		return nil, fmt.Errorf("unsupported connector type %q", cType)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil, errors.New("webhook payload body is empty")
	}

	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, fmt.Errorf("invalid JSON webhook payload: %w", err)
	}
	if len(payload) == 0 {
		return nil, errors.New("webhook payload cannot be an empty JSON object")
	}

	hasEvent := hasNonEmptyString(payload, "event", "type", "action", "eventType")
	switch cType {
	case TypeGSC:
		if !hasEvent && payload["siteUrl"] == nil && payload["site_url"] == nil && payload["rows"] == nil {
			return nil, errors.New("GSC webhook requires event/type, siteUrl, or rows")
		}
	case TypeGA4:
		if !hasEvent && payload["propertyId"] == nil && payload["property_id"] == nil && payload["rows"] == nil {
			return nil, errors.New("GA4 webhook requires event/type, propertyId, or rows")
		}
	case TypeCMS:
		if !hasEvent && payload["sys"] == nil && payload["post"] == nil && payload["slug"] == nil && payload["id"] == nil {
			return nil, errors.New("CMS webhook requires event/type, post, sys, slug, or id")
		}
	case TypeGit:
		if !hasEvent && payload["repository"] == nil && payload["pull_request"] == nil && payload["ref"] == nil {
			return nil, errors.New("Git webhook requires event/action, repository, pull_request, or ref")
		}
	}

	return payload, nil
}

func hasNonEmptyString(m map[string]any, keys ...string) bool {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return true
			}
		}
	}
	return false
}
