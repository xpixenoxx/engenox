// internal/crawler/robots.go — RFC 9309 robots.txt parser, rule matcher, and AI crawler access matrix.

package crawler

import (
	"math"
	"strconv"
	"strings"
)

// TargetBots are the key AI answer-engine and search crawlers evaluated in every audit.
var TargetBots = []string{
	"GPTBot",
	"OAI-SearchBot",
	"ChatGPT-User",
	"PerplexityBot",
	"ClaudeBot",
	"Google-Extended",
	"Googlebot",
	"CCBot",
}

type robotsRule struct {
	allow   bool
	pattern string
}

type robotsGroup struct {
	agents     []string
	rules      []robotsRule
	crawlDelay float64
}

// RobotsRules represents parsed RFC 9309 directives for a domain.
type RobotsRules struct {
	groups   []robotsGroup
	sitemaps []string
}

// ParseRobots parses raw robots.txt content into RFC 9309 groups and sitemaps.
func ParseRobots(raw string) *RobotsRules {
	cleaned := strings.TrimPrefix(raw, "\xef\xbb\xbf")
	lines := strings.Split(cleaned, "\n")

	parsed := &RobotsRules{
		groups:   make([]robotsGroup, 0),
		sitemaps: make([]string, 0),
	}

	var current *robotsGroup
	sawNonAgentDirective := false
	seenSitemap := make(map[string]bool)

	for _, line := range lines {
		if idx := strings.IndexByte(line, '#'); idx >= 0 {
			line = line[:idx]
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}

		colon := strings.IndexByte(line, ':')
		if colon < 0 {
			continue
		}
		field := strings.ToLower(strings.TrimSpace(line[:colon]))
		val := strings.TrimSpace(line[colon+1:])

		switch field {
		case "user-agent":
			if val == "" {
				continue
			}
			if current == nil || sawNonAgentDirective {
				parsed.groups = append(parsed.groups, robotsGroup{
					agents: []string{strings.ToLower(val)},
				})
				current = &parsed.groups[len(parsed.groups)-1]
				sawNonAgentDirective = false
			} else {
				current.agents = append(current.agents, strings.ToLower(val))
			}
		case "allow":
			if current != nil {
				sawNonAgentDirective = true
				if val != "" {
					current.rules = append(current.rules, robotsRule{allow: true, pattern: val})
				}
			}
		case "disallow":
			if current != nil {
				sawNonAgentDirective = true
				// Per RFC 9309, empty Disallow value allows all paths and adds no disallow rule.
				if val != "" {
					current.rules = append(current.rules, robotsRule{allow: false, pattern: val})
				}
			}
		case "crawl-delay":
			if current != nil {
				sawNonAgentDirective = true
				if delay, err := strconv.ParseFloat(val, 64); err == nil && delay > 0 && !math.IsNaN(delay) {
					current.crawlDelay = delay
				}
			}
		case "sitemap":
			if val != "" && !seenSitemap[val] {
				seenSitemap[val] = true
				parsed.sitemaps = append(parsed.sitemaps, val)
			}
		}
	}

	return parsed
}

// Sitemaps returns unique sitemap URLs declared in robots.txt.
func (r *RobotsRules) Sitemaps() []string {
	if r == nil {
		return nil
	}
	out := make([]string, len(r.sitemaps))
	copy(out, r.sitemaps)
	return out
}

// Evaluate computes whether userAgent may access targetPath (e.g., "/" or "/pricing?a=1")
// per RFC 9309 longest-rule-length matching (with Allow winning exact length ties).
func (r *RobotsRules) Evaluate(userAgent, targetPath string) BotAccessResult {
	res := BotAccessResult{
		Bot:     userAgent,
		Allowed: true,
	}
	if r == nil || len(r.groups) == 0 {
		return res
	}
	if targetPath == "" {
		targetPath = "/"
	}

	group := r.selectGroup(userAgent)
	if group == nil {
		return res
	}
	res.CrawlDelaySeconds = group.crawlDelay

	bestLen := -1
	bestAllow := true
	bestRule := ""

	for _, rule := range group.rules {
		if matchRobotsPattern(rule.pattern, targetPath) {
			patLen := len(rule.pattern)
			if patLen > bestLen || (patLen == bestLen && rule.allow && !bestAllow) {
				bestLen = patLen
				bestAllow = rule.allow
				if rule.allow {
					bestRule = "Allow: " + rule.pattern
				} else {
					bestRule = "Disallow: " + rule.pattern
				}
			}
		}
	}

	res.Allowed = bestAllow
	res.MatchedRule = bestRule
	return res
}

// EvaluateAll evaluates all tracked AI and search bots against the root path "/".
func (r *RobotsRules) EvaluateAll(targetPath string) []BotAccessResult {
	results := make([]BotAccessResult, 0, len(TargetBots))
	for _, bot := range TargetBots {
		results = append(results, r.Evaluate(bot, targetPath))
	}
	return results
}

func (r *RobotsRules) selectGroup(userAgent string) *robotsGroup {
	product := extractAgentProduct(userAgent)
	var specificGroup *robotsGroup
	specificLen := -1
	var wildcardGroup *robotsGroup

	for i := range r.groups {
		g := &r.groups[i]
		for _, agent := range g.agents {
			if agent == "*" {
				if wildcardGroup == nil {
					wildcardGroup = g
				}
				continue
			}
			// Match exact token or product prefix per RFC 9309
			if strings.Contains(product, agent) && len(agent) > specificLen {
				specificLen = len(agent)
				specificGroup = g
			}
		}
	}

	if specificGroup != nil {
		return specificGroup
	}
	return wildcardGroup
}

func extractAgentProduct(ua string) string {
	lower := strings.ToLower(strings.TrimSpace(ua))
	if slash := strings.IndexByte(lower, '/'); slash > 0 {
		return lower[:slash]
	}
	if space := strings.IndexByte(lower, ' '); space > 0 {
		return lower[:space]
	}
	return lower
}

// matchRobotsPattern matches RFC 9309 path rules with '*' wildcards and optional '$' end anchor.
func matchRobotsPattern(pattern, target string) bool {
	if pattern == "" {
		return false
	}
	mustEnd := strings.HasSuffix(pattern, "$")
	if mustEnd {
		pattern = pattern[:len(pattern)-1]
	}

	parts := strings.Split(pattern, "*")
	// Anchor at index 0 unless pattern starts with '*'
	pos := 0
	if parts[0] != "" {
		if !strings.HasPrefix(target, parts[0]) {
			return false
		}
		pos = len(parts[0])
	}

	for i := 1; i < len(parts); i++ {
		seg := parts[i]
		if seg == "" {
			continue
		}
		idx := strings.Index(target[pos:], seg)
		if idx < 0 {
			return false
		}
		pos += idx + len(seg)
	}

	if mustEnd {
		last := parts[len(parts)-1]
		if last == "" {
			return true
		}
		return strings.HasSuffix(target, last) && pos == len(target)
	}
	return true
}
