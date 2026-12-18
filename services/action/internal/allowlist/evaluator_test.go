package allowlist

import "testing"

func TestEvaluator_EmptyAllowListDeniesByDefault(t *testing.T) {
	eval := NewEvaluator()
	store := NewInMemoryConfigStore()

	cfg := store.GetConfig("tenant-unconfigured")
	res := eval.Evaluate(cfg, []string{"schema.jsonld"})
	if res.Allowed {
		t.Fatalf("expected empty allow-list to deny by default")
	}
}

func TestEvaluator_NestedDenyGlobsNonOverridable(t *testing.T) {
	eval := NewEvaluator()
	cfg := TenantConfig{
		TenantID:   "tenant-1",
		AllowGlobs: []string{"**/*"},
	}

	blocked := []string{
		".env",
		"apps/web/.env.local",
		".github/workflows/deploy.yml",
		"packages/web/package.json",
		"services/app/config/settings.json",
		"scripts/bootstrap.sh",
		"deploy/Dockerfile",
	}

	for _, path := range blocked {
		res := eval.Evaluate(cfg, []string{path})
		if res.Allowed {
			t.Errorf("expected platform deny-list to block %q", path)
		}
		if res.DenyMatched == "" {
			t.Errorf("expected DenyMatched to be set for %q", path)
		}
	}
}

func TestEvaluator_TenantScopedAllowGlobs(t *testing.T) {
	eval := NewEvaluator()
	store := NewInMemoryConfigStore()
	store.SetConfig(TenantConfig{
		TenantID:   "tenant-a",
		AllowGlobs: []string{"schema.jsonld", "brand-card/*.json"},
	})

	res := eval.Evaluate(store.GetConfig("tenant-a"), []string{"schema.jsonld"})
	if !res.Allowed || res.MatchedGlob != "schema.jsonld" {
		t.Fatalf("expected schema.jsonld to be allowed, got %+v", res)
	}

	resNested := eval.Evaluate(store.GetConfig("tenant-a"), []string{"brand-card/hero.json"})
	if !resNested.Allowed || resNested.MatchedGlob != "brand-card/*.json" {
		t.Fatalf("expected brand-card/hero.json to be allowed, got %+v", resNested)
	}

	resDisallowed := eval.Evaluate(store.GetConfig("tenant-a"), []string{"content-brief.md"})
	if resDisallowed.Allowed {
		t.Fatalf("expected content-brief.md to be rejected when not in tenant allow-list")
	}
}
