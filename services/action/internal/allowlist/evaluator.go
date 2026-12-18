// allowlist/evaluator.go — per-tenant allow-list-glob evaluation (M3).
//
// The allow-list is tenant-scoped, defaults empty (fail closed). The deny-list
// is platform-controlled and NON-OVERRIDABLE (15 §5a). Evaluation is structural:
// match proposed diff paths against globs. This is the FIRST gate before Cedar.
//
// Cites: 15 §5a, 12 §3, 26 §4, ADR-0007 #4 (thin = one glob; mechanism NOT thinned).

package allowlist

import (
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

type Evaluator struct {
	// Platform deny-list (non-overridable, shipped with binary)
	denyGlobs []string
}

func NewEvaluator() *Evaluator {
	return &Evaluator{
		denyGlobs: []string{
			"**/.env*",
			"**/package.json",
			"**/*.sh",
			"**/Dockerfile",
			".github/**",
			"**/config/*.{ts,js,json}",
		},
	}
}

// PlatformDenyGlobs returns a defensive copy of the non-overridable platform deny-list globs.
func (e *Evaluator) PlatformDenyGlobs() []string {
	out := make([]string, len(e.denyGlobs))
	copy(out, e.denyGlobs)
	return out
}

// TenantConfig holds the tenant's allow-list configuration.
type TenantConfig struct {
	TenantID   string
	AllowGlobs []string
}

// ConfigStore retrieves and manages per-tenant allow-list configurations.
type ConfigStore interface {
	GetConfig(tenantID string) TenantConfig
	SetConfig(cfg TenantConfig)
}

// InMemoryConfigStore is a thread-safe per-tenant allow-list store defaulting empty.
type InMemoryConfigStore struct {
	mu      sync.RWMutex
	configs map[string]TenantConfig
}

func NewInMemoryConfigStore() *InMemoryConfigStore {
	return &InMemoryConfigStore{
		configs: make(map[string]TenantConfig),
	}
}

func (s *InMemoryConfigStore) GetConfig(tenantID string) TenantConfig {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if cfg, ok := s.configs[tenantID]; ok {
		globs := make([]string, len(cfg.AllowGlobs))
		copy(globs, cfg.AllowGlobs)
		return TenantConfig{
			TenantID:   cfg.TenantID,
			AllowGlobs: globs,
		}
	}
	if cfg, ok := s.configs["*"]; ok {
		globs := make([]string, len(cfg.AllowGlobs))
		copy(globs, cfg.AllowGlobs)
		return TenantConfig{
			TenantID:   tenantID,
			AllowGlobs: globs,
		}
	}
	return TenantConfig{
		TenantID:   tenantID,
		AllowGlobs: nil,
	}
}

func (s *InMemoryConfigStore) SetConfig(cfg TenantConfig) {
	s.mu.Lock()
	defer s.mu.Unlock()
	globs := make([]string, len(cfg.AllowGlobs))
	copy(globs, cfg.AllowGlobs)
	s.configs[cfg.TenantID] = TenantConfig{
		TenantID:   cfg.TenantID,
		AllowGlobs: globs,
	}
}

// EvaluationResult captures the outcome of allow-list evaluation.
type EvaluationResult struct {
	Allowed        bool
	MatchedGlob    string
	DenyMatched    string
	ViolatingPaths []string
}

// Evaluate checks if the proposed diff paths are within the tenant's allow-list
// and don't violate the platform deny-list.
func (e *Evaluator) Evaluate(config TenantConfig, diffPaths []string) EvaluationResult {
	// First: check deny-list (platform-controlled, non-overridable)
	for _, path := range diffPaths {
		for _, denyGlob := range e.denyGlobs {
			if matchGlob(denyGlob, path) {
				return EvaluationResult{
					Allowed:        false,
					DenyMatched:    denyGlob,
					ViolatingPaths: []string{path},
				}
			}
		}
	}

	// If allow-list is empty or diffPaths is empty, deny by default (secure by default)
	if len(config.AllowGlobs) == 0 || len(diffPaths) == 0 {
		return EvaluationResult{
			Allowed:        false,
			ViolatingPaths: diffPaths,
		}
	}

	var firstMatchedGlob string
	// Check each path against allow-list
	for _, path := range diffPaths {
		allowed := false
		for _, allowGlob := range config.AllowGlobs {
			if matchGlob(allowGlob, path) {
				allowed = true
				if firstMatchedGlob == "" {
					firstMatchedGlob = allowGlob
				}
				break
			}
		}
		if !allowed {
			return EvaluationResult{
				Allowed:        false,
				ViolatingPaths: []string{path},
			}
		}
	}

	return EvaluationResult{
		Allowed:     true,
		MatchedGlob: firstMatchedGlob,
	}
}

// matchGlob performs normalized forward-slash glob matching with **, *, ?, and {a,b} support.
func matchGlob(pattern, path string) bool {
	normPattern := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(pattern)), "./")
	normPath := strings.TrimPrefix(filepath.ToSlash(strings.TrimSpace(path)), "./")
	if normPattern == "" || normPath == "" {
		return false
	}

	re, err := globToRegexp(normPattern)
	if err != nil {
		return false
	}
	return re.MatchString(normPath)
}

func globToRegexp(pattern string) (*regexp.Regexp, error) {
	var b strings.Builder
	b.WriteString("^")

	for i := 0; i < len(pattern); {
		switch pattern[i] {
		case '*':
			if i+1 < len(pattern) && pattern[i+1] == '*' {
				if i+2 < len(pattern) && pattern[i+2] == '/' {
					// "**/" matches zero or more directory segments
					b.WriteString("(?:.*/)?")
					i += 3
				} else {
					b.WriteString(".*")
					i += 2
				}
			} else {
				b.WriteString("[^/]*")
				i++
			}
		case '?':
			b.WriteString("[^/]")
			i++
		case '{':
			end := strings.IndexByte(pattern[i+1:], '}')
			if end != -1 {
				alts := strings.Split(pattern[i+1:i+1+end], ",")
				b.WriteString("(?:")
				for idx, alt := range alts {
					if idx > 0 {
						b.WriteByte('|')
					}
					b.WriteString(regexp.QuoteMeta(alt))
				}
				b.WriteByte(')')
				i += end + 2
			} else {
				b.WriteString(regexp.QuoteMeta("{"))
				i++
			}
		default:
			b.WriteString(regexp.QuoteMeta(pattern[i : i+1]))
			i++
		}
	}

	b.WriteByte('$')
	return regexp.Compile(b.String())
}
