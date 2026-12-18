package githubapp

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestNewClientFromConfig_AcceptsPEMBytes(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{
		Type:  "RSA PRIVATE KEY",
		Bytes: x509.MarshalPKCS1PrivateKey(priv),
	})

	client, err := NewClientFromConfig(Config{
		AppID:          12345,
		InstallationID: 67890,
		PrivateKey:     string(pemBytes),
	})
	if err != nil {
		t.Fatalf("NewClientFromConfig failed with valid PEM key: %v", err)
	}
	if client == nil {
		t.Fatal("expected non-nil github.Client")
	}
}

func TestExchangeOAuthCodeSuccessAndError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.FormValue("code") == "bad-code" {
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":             "bad_verification_code",
				"error_description": "The code passed is incorrect or expired.",
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{
			"access_token": "ghu_oauth_token_123",
			"token_type":   "bearer",
		})
	}))
	defer srv.Close()

	tok, err := ExchangeOAuthCode(context.Background(), "cid", "csec", "good-code", "http://localhost:3000/api/oauth/github/callback", srv.URL)
	if err != nil || tok != "ghu_oauth_token_123" {
		t.Fatalf("expected ghu_oauth_token_123, got tok=%q err=%v", tok, err)
	}

	if _, err := ExchangeOAuthCode(context.Background(), "cid", "csec", "bad-code", "", srv.URL); err == nil {
		t.Fatal("expected error description on bad_verification_code")
	}
}
