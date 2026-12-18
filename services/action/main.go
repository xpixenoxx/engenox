// main.go — ActionService entry point (M3).
//
// The Action layer is the ONLY external-side-effect boundary.
// It owns: GitHub App credential (Vault), allow-list-glob, diff-review blocker,
// Cedar two-pass gate, signed manifest, pre-staged rollback-hash, idempotency.
// No LLM touches this service; the Cedar gate is the symbolic commitment.
//
// Cites: 25 §3 M3, 15 §5, 12 §3-5, 09 §6, ADR-0007 #4.

package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/engenox/contracts/generated/go/engenox/service/v1/servicev1connect"
	engkg "github.com/engenox/kg"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"

	"github.com/engenox/services/action/internal/allowlist"
	"github.com/engenox/services/action/internal/cedargate"
	"github.com/engenox/services/action/internal/diffreview"
	"github.com/engenox/services/action/internal/githubapp"
	"github.com/engenox/services/action/internal/idempotency"
	"github.com/engenox/services/action/internal/ledger"
	"github.com/engenox/services/action/internal/manifest"
	"github.com/engenox/services/action/internal/server"
)

const (
	serviceName    = "action"
	defaultPort    = "9091"
	otelEndpoint   = "OTEL_EXPORTER_OTLP_ENDPOINT"
	githubAppID    = "GITHUB_APP_ID"
	githubAppKey   = "GITHUB_APP_PRIVATE_KEY"
	githubAppInstall = "GITHUB_APP_INSTALLATION_ID"
	vaultAddr      = "VAULT_ADDR"
	vaultToken     = "VAULT_TOKEN"
)

func main() {
	loadLocalEnv()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// OTel setup
	tp, err := initTracer(ctx)
	if err != nil {
		log.Printf("WARN: OTel init failed: %v", err)
	} else {
		defer func() { _ = tp.Shutdown(ctx) }()
	}

	// GitHub App client
	ghClient, err := githubapp.NewClient(ctx)
	if err != nil {
		log.Fatalf("GitHub App client init failed: %v", err)
	}

	// Signing key for manifests (in production: from Vault/HSM)
	signingKey, err := loadOrGenerateSigningKey()
	if err != nil {
		log.Fatalf("Signing key init failed: %v", err)
	}

	// Idempotency store (in production: Redis/Valkey with TTL)
	idemStore := idempotency.NewInMemoryStore()

	// Policy store for Cedar (in production: compiled policies from config)
	policyStore := cedargate.NewInMemoryPolicyStore()
	if err := policyStore.LoadDefaultPolicies(); err != nil {
		log.Fatalf("Cedar policy load failed: %v", err)
	}

	// Dial ledger + Proposal + GitHub connection persistence (Postgres + RLS when DATABASE_URL is reachable, else local JSON durability)
	var dialLedger ledger.LedgerStore
	var proposalStore server.ProposalPersistence
	var ghConnStore server.GitHubConnectionPersistence
	storageMode := "local-disk"
	var pgPool *pgxpool.Pool

	if dbURL := strings.TrimSpace(os.Getenv("DATABASE_URL")); dbURL != "" {
		dbCtx, dbCancel := context.WithTimeout(ctx, 15*time.Second)
		if pool, err := engkg.OpenPostgresPool(dbCtx, dbURL); err != nil {
			log.Printf("[%s] WARN: DATABASE_URL unreachable (%v); using local-disk persistence", serviceName, err)
		} else if schemaErr := engkg.ApplyPersistenceSchema(dbCtx, pool); schemaErr != nil {
			log.Printf("[%s] WARN: schema bootstrap failed (%v); using local-disk persistence", serviceName, schemaErr)
			pool.Close()
		} else {
			pgPool = pool
			dialLedger = ledger.NewPostgresDialLedger(pgPool)
			proposalStore = server.NewPostgresProposalPersistence(pgPool)
			ghConnStore = server.NewPostgresGitHubConnectionPersistence(pgPool)
			storageMode = "postgres"
			log.Printf("[%s] Connected to Postgres + RLS persistence", serviceName)
		}
		dbCancel()
	}
	if pgPool == nil {
		dialLedger = ledger.NewFileDialLedger(filepath.Join(os.TempDir(), "engenox-action-dial-ledger.json"))
		proposalStore = server.NewFileProposalPersistence(filepath.Join(os.TempDir(), "engenox-action-proposals.json"))
		ghConnStore = server.NewFileGitHubConnectionPersistence(filepath.Join(os.TempDir(), "engenox-action-github-connections.json"))
	}
	axisEvaluator := ledger.NewInMemoryThreeAxisEvaluator()
	demoteEvaluator := ledger.NewInMemoryDemoteOnAlert()

	// Dial gate evaluator orchestrates Cedar + three-axis + demote-on-alert
	dialGateEval := ledger.NewDialGateEvaluator(
		cedargate.NewGate(policyStore),
		dialLedger,
		axisEvaluator,
		demoteEvaluator,
	)

	allowListStore := allowlist.NewInMemoryConfigStore()
	if rawAllowGlobs := strings.TrimSpace(os.Getenv("ACTION_TENANT_ALLOW_GLOBS")); rawAllowGlobs != "" {
		var tenantGlobs map[string][]string
		if err := json.Unmarshal([]byte(rawAllowGlobs), &tenantGlobs); err != nil {
			log.Fatalf("Invalid ACTION_TENANT_ALLOW_GLOBS JSON: %v", err)
		}
		for tid, globs := range tenantGlobs {
			allowListStore.SetConfig(allowlist.TenantConfig{
				TenantID:   tid,
				AllowGlobs: globs,
			})
		}
	} else if !isProductionEnv() {
		// Safe local dev Co-pilot allow-list for standard Engenox intervention artifacts.
		// Platform deny-globs (**/.env*, **/package.json, **/*.sh, .github/**) remain non-overridable.
		allowListStore.SetConfig(allowlist.TenantConfig{
			TenantID:   "*",
			AllowGlobs: []string{"schema.jsonld", "content-brief.md", "brand-card/*.json"},
		})
	}

	hasGitHubEnvCreds := strings.TrimSpace(os.Getenv(githubAppID)) != "" ||
		strings.TrimSpace(os.Getenv("GITHUB_TOKEN")) != "" ||
		strings.TrimSpace(os.Getenv("GITHUB_PAT")) != ""
	localStagedPRMode := !isProductionEnv() && !hasGitHubEnvCreds
	if localStagedPRMode {
		log.Printf("[%s] GITHUB_APP_ID / GITHUB_TOKEN not set — running in Local Co-Pilot Staged PR mode until a repo is connected", serviceName)
	} else {
		log.Printf("[%s] Live GitHub PR mode active", serviceName)
	}

	// Action service implementation
	svc := server.NewActionService(server.ActionServiceDeps{
		GitHubClient:      ghClient,
		SigningKey:        signingKey,
		Idempotency:       idemStore,
		PolicyStore:       policyStore,
		AllowListEval:     allowlist.NewEvaluator(),
		AllowListStore:    allowListStore,
		DiffReviewer:      diffreview.NewReviewer(diffreview.Config{}),
		CedarGate:         cedargate.NewGate(policyStore),
		ManifestGen:       manifest.NewGenerator(signingKey),
		ManifestStore:     manifest.NewInMemoryManifestStore(),
		DialLedger:        dialLedger,
		DialGateEval:      dialGateEval,
		ProposalStore:     proposalStore,
		GitHubConnStore:   ghConnStore,
		LocalStagedPRMode: localStagedPRMode,
	})

	// ConnectRPC HTTP handler (supports Connect, gRPC, gRPC-Web)
	path, handler := servicev1connect.NewActionServiceHandler(svc)
	mux := http.NewServeMux()
	mux.Handle(path, handler)
	svc.RegisterHTTPRoutes(mux)

	pubPrefix := svc.PublicKeyHex()
	if len(pubPrefix) > 16 {
		pubPrefix = pubPrefix[:16]
	}

	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"status":               "ok",
			"service":              serviceName,
			"mode":                 svc.ModeLabel(),
			"storage":              storageMode,
			"llmCount":             0,
			"signingPublicKeyPrefix": pubPrefix,
		})
	})
	mux.HandleFunc("/ready", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","service":"action"}`))
	})

	// HTTP server with h2c for gRPC support
	port := os.Getenv("PORT")
	if port == "" {
		port = defaultPort
	}

	// h2c allows gRPC over HTTP/2 without TLS (for local dev)
	h2cHandler := h2c.NewHandler(mux, &http2.Server{})

	httpServer := &http.Server{
		Addr:    ":" + port,
		Handler: h2cHandler,
	}

	// Start server
	go func() {
		log.Printf("[%s] ConnectRPC server listening on :%s (h2c)", serviceName, port)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("serve failed: %v", err)
		}
	}()

	// Graceful shutdown
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
	log.Println("Shutting down...")
	ctxShut, cancelShut := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelShut()
	_ = httpServer.Shutdown(ctxShut)
	cancel()
	time.Sleep(500 * time.Millisecond)
}

func initTracer(ctx context.Context) (*sdktrace.TracerProvider, error) {
	endpoint := os.Getenv(otelEndpoint)
	if endpoint == "" {
		endpoint = "localhost:4317"
	}

	exporter, err := otlptracegrpc.New(ctx,
		otlptracegrpc.WithEndpoint(endpoint),
		otlptracegrpc.WithInsecure(),
	)
	if err != nil {
		return nil, err
	}

	res, err := resource.New(ctx,
		resource.WithAttributes(
			semconv.ServiceName(serviceName),
			semconv.ServiceVersion("0.1.0"),
		),
	)
	if err != nil {
		return nil, err
	}

	tp := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exporter),
		sdktrace.WithResource(res),
	)
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{},
		propagation.Baggage{},
	))

	return tp, nil
}

func parseEd25519PrivateKey(raw string) (ed25519.PrivateKey, error) {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "-----BEGIN") {
		block, _ := pem.Decode([]byte(trimmed))
		if block == nil {
			return nil, fmt.Errorf("failed to decode PEM private key")
		}
		parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("parse PKCS8 key: %w", err)
		}
		priv, ok := parsed.(ed25519.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("PEM key is not Ed25519")
		}
		return priv, nil
	}

	bytes, err := hex.DecodeString(trimmed)
	if err != nil {
		return nil, fmt.Errorf("decode hex signing key: %w", err)
	}
	if len(bytes) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("invalid Ed25519 key size: %d bytes (want %d)", len(bytes), ed25519.PrivateKeySize)
	}
	return ed25519.PrivateKey(bytes), nil
}

func isProductionEnv() bool {
	for _, k := range []string{"ENV", "APP_ENV", "NODE_ENV"} {
		if strings.EqualFold(strings.TrimSpace(os.Getenv(k)), "production") {
			return true
		}
	}
	return false
}

// loadLocalEnv loads key=value pairs from .env.local in the current directory or repo root
// for local developer convenience, without overwriting variables already set in the shell.
func loadLocalEnv() {
	if isProductionEnv() {
		return
	}
	candidates := []string{
		".env.local",
		filepath.Join("..", "..", ".env.local"),
	}
	for _, p := range candidates {
		raw, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(raw), "\n") {
			trimmed := strings.TrimSpace(strings.TrimSuffix(line, "\r"))
			if trimmed == "" || strings.HasPrefix(trimmed, "#") {
				continue
			}
			eq := strings.IndexByte(trimmed, '=')
			if eq <= 0 {
				continue
			}
			key := strings.TrimSpace(trimmed[:eq])
			val := strings.TrimSpace(trimmed[eq+1:])
			val = strings.Trim(val, `"'`)
			if key != "" && os.Getenv(key) == "" {
				_ = os.Setenv(key, val)
			}
		}
		break
	}
}

func loadOrGenerateSigningKey() (ed25519.PrivateKey, error) {
	if rawKey := os.Getenv("ACTION_SIGNING_KEY"); strings.TrimSpace(rawKey) != "" {
		return parseEd25519PrivateKey(rawKey)
	}

	keyPath := strings.TrimSpace(os.Getenv("ACTION_SIGNING_KEY_PATH"))
	if keyPath != "" {
		if data, err := os.ReadFile(keyPath); err == nil {
			return parseEd25519PrivateKey(string(data))
		} else if !os.IsNotExist(err) {
			return nil, fmt.Errorf("read ACTION_SIGNING_KEY_PATH %q: %w", keyPath, err)
		}
	}

	if isProductionEnv() {
		return nil, fmt.Errorf("ACTION_SIGNING_KEY or existing ACTION_SIGNING_KEY_PATH is required in production")
	}

	if keyPath == "" {
		keyPath = ".engenox-action-signing.key"
		if data, err := os.ReadFile(keyPath); err == nil {
			return parseEd25519PrivateKey(string(data))
		} else if !os.IsNotExist(err) {
			return nil, fmt.Errorf("read local signing key %q: %w", keyPath, err)
		}
	}

	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile(keyPath, []byte(hex.EncodeToString(priv)), 0o600); err != nil {
		return nil, fmt.Errorf("persist local dev signing key to %q: %w", keyPath, err)
	}
	log.Printf("[action] Persisted local dev signing key to %s (pub: %s)", keyPath, hex.EncodeToString(pub))
	return priv, nil
}