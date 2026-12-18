// cmd/main.go — PerceptionService gRPC server entry point (T14 exemplar).
//
// The perception layer runs the probe fleet: fan-out queries to AI surfaces,
// fan-in answers through the gateway Extract seam, write SurfaceAssertion nodes
// to the truth spine via libs/kg. This is the ONLY service that touches the
// gateway Extract seam directly (CLAUDE.md §5: gateway is leaf-only).
//
// Cites: 11 §2/§3 (perception responsibilities + seams), 13 §2 (KG write path),
//        24 §3 (services called via generated gRPC client), ADR-0007 M3-thin.

package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"

	"github.com/engenox/contracts/generated/go/engenox/service/v1/servicev1connect"
	"github.com/engenox/perception/internal/crawler"
	"github.com/engenox/perception/internal/probe"
	"github.com/engenox/perception/internal/server"
)

func main() {
	loadLocalEnv()
	logConfiguredProbeKeys()

	defaultAddr := ":9090"
	if port := os.Getenv("PORT"); port != "" {
		defaultAddr = ":" + port
	}
	addr := flag.String("addr", defaultAddr, "ConnectRPC/gRPC listen address")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	srv := server.New()
	path, handler := servicev1connect.NewPerceptionServiceHandler(srv)
	crawlEngine := crawler.NewEngine(crawler.DefaultConfig())

	mux := http.NewServeMux()
	mux.Handle(path, handler)
	mux.Handle("/v1/crawl", crawler.NewHTTPHandler(crawlEngine))
	mux.Handle("/v1/probes", srv.ProbesHandler())
	mux.Handle("/v1/consent", srv.ConsentHandler())
	mux.Handle("/v1/kg/assertions", srv.KGAssertionsHandler())
	mux.Handle("/v1/kg/brand-card", srv.KGBrandCardHandler())
	mux.Handle("/v1/kg/competitors", srv.KGCompetitorsHandler())
	mux.Handle("/v1/conflicts", srv.ConflictsHandler())
	mux.Handle("/v1/connectors", srv.ConnectorsHandler())
	mux.Handle("/v1/connectors/", srv.ConnectorsHandler())
	mux.Handle("/v1/pixel/events", srv.PixelEventsHandler())
	mux.Handle("/v1/pixel/config", srv.PixelConfigHandler())
	mux.Handle("/v1/pixel/summary", srv.PixelSummaryHandler())
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","service":"perception","storage":"` + srv.StorageMode() + `"}`))
	})
	mux.HandleFunc("/ready", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","service":"perception"}`))
	})

	h2cHandler := h2c.NewHandler(mux, &http2.Server{})
	httpServer := &http.Server{
		Addr:    *addr,
		Handler: h2cHandler,
	}

	go func() {
		log.Printf("[perception] ConnectRPC + HTTP server listening on %s (h2c)", *addr)
		if err := httpServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("serve failed: %v", err)
		}
	}()

	<-ctx.Done()
	log.Println("Shutting down...")
	shutCtx, cancelShut := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelShut()
	_ = httpServer.Shutdown(shutCtx)
	log.Println("Stopped")
}

func loadLocalEnv() {
	if os.Getenv("NODE_ENV") == "production" || os.Getenv("ENGENOX_ENV") == "production" {
		return
	}
	candidates := []string{".env.local", filepath.Join("..", "..", ".env.local")}
	for _, path := range candidates {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(raw), "\n") {
			trimmed := strings.TrimSpace(line)
			if trimmed == "" || strings.HasPrefix(trimmed, "#") {
				continue
			}
			trimmed = strings.TrimPrefix(trimmed, "export ")
			eq := strings.IndexByte(trimmed, '=')
			if eq <= 0 {
				continue
			}
			key := strings.TrimSpace(trimmed[:eq])
			val := strings.TrimSpace(trimmed[eq+1:])
			if len(val) >= 2 {
				if (val[0] == '"' && val[len(val)-1] == '"') || (val[0] == '\'' && val[len(val)-1] == '\'') {
					val = val[1 : len(val)-1]
				}
			}
			if key != "" && os.Getenv(key) == "" && val != "" {
				_ = os.Setenv(key, val)
			}
		}
	}
}

func logConfiguredProbeKeys() {
	var live []string
	for _, surf := range probe.AllSupportedSurfaces {
		if probe.HasLiveAPIKey(surf) {
			live = append(live, probe.SurfaceShortName(surf))
		}
	}
	if len(live) == 0 {
		log.Println("[perception] Live AI provider API keys: none (using live_web_grounded mode)")
		return
	}
	log.Printf("[perception] Live AI provider API keys configured: %s", strings.Join(live, ", "))
}