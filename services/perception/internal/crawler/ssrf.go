// internal/crawler/ssrf.go — Strict SSRF IP/DNS guards, URL normalization, same-origin checks, and asset filters.

package crawler

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strings"
	"time"
)

var cgnatCIDR = func() *net.IPNet {
	_, cidr, _ := net.ParseCIDR("100.64.0.0/10")
	return cidr
}()

var trackingParams = map[string]bool{
	"fbclid":     true,
	"gclid":      true,
	"dclid":      true,
	"msclkid":    true,
	"mc_cid":     true,
	"mc_eid":     true,
	"ref":        true,
	"_hsenc":     true,
	"_hsmi":      true,
	"igshid":     true,
	"yclid":      true,
	"srsltid":    true,
	"gad_source": true,
	"gbraid":     true,
	"wbraid":     true,
	"_ga":        true,
	"_gl":        true,
	"_pos":       true,
	"_sid":       true,
	"_ss":        true,
	"oseid":      true,
	"replytocom": true,
}

var skipAssetExts = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true,
	".svg": true, ".ico": true, ".bmp": true, ".tiff": true, ".avif": true,
	".pdf": true, ".zip": true, ".tar": true, ".gz": true, ".rar": true, ".7z": true,
	".mp4": true, ".webm": true, ".mov": true, ".mp3": true, ".wav": true, ".ogg": true,
	".woff": true, ".woff2": true, ".ttf": true, ".otf": true, ".eot": true,
	".css": true, ".js": true, ".mjs": true, ".cjs": true, ".map": true,
	".json": true, ".xml": true, ".rss": true, ".atom": true, ".csv": true,
}

func isDisallowedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	if ipv4 := ip.To4(); ipv4 != nil && cgnatCIDR != nil && cgnatCIDR.Contains(ipv4) {
		return true
	}
	return false
}

// ValidateTargetURL checks scheme (http/https), host presence, and literal IP safety.
func ValidateTargetURL(raw string, allowPrivate bool) (*url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, errors.New("url is required")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("invalid url: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("unsupported url scheme %q: only http and https are allowed", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return nil, errors.New("url host is required")
	}
	if !allowPrivate {
		if strings.EqualFold(host, "localhost") || strings.HasSuffix(strings.ToLower(host), ".local") || strings.HasSuffix(strings.ToLower(host), ".internal") {
			return nil, fmt.Errorf("blocked local/internal hostname %q", host)
		}
		if ip := net.ParseIP(host); ip != nil && isDisallowedIP(ip) {
			return nil, fmt.Errorf("blocked private or reserved IP %s", ip.String())
		}
	}
	return u, nil
}

// NewHTTPClient creates an HTTP client enforcing SSRF IP/DNS validation across requests and redirects.
func NewHTTPClient(cfg Config) *http.Client {
	dialer := &net.Dialer{
		Timeout:   8 * time.Second,
		KeepAlive: 30 * time.Second,
	}

	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		// A custom DialContext silently disables HTTP/2 in net/http. Browsers and Screaming Frog speak HTTP/2 to
		// Shopify/Cloudflare; HTTP/1.1-only clients get far stricter per-connection rate limits.
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          64,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       45 * time.Second,
		TLSHandshakeTimeout:   8 * time.Second,
		ResponseHeaderTimeout: cfg.RequestTimeout,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("no IP addresses resolved for %s", host)
			}

			var ipv4Safe, ipv6Safe []string
			for _, ipAddr := range ips {
				if !cfg.AllowPrivateIPs && isDisallowedIP(ipAddr.IP) {
					continue
				}
				joined := net.JoinHostPort(ipAddr.IP.String(), port)
				if ipAddr.IP.To4() != nil {
					ipv4Safe = append(ipv4Safe, joined)
				} else {
					ipv6Safe = append(ipv6Safe, joined)
				}
			}
			// Prefer IPv4 first to avoid Windows IPv6 stall hangs when A succeeds quickly.
			safeAddrs := append(ipv4Safe, ipv6Safe...)
			if len(safeAddrs) == 0 {
				return nil, fmt.Errorf("blocked SSRF target %s (resolved only private/reserved IPs)", host)
			}

			var lastErr error
			for _, target := range safeAddrs {
				conn, dialErr := dialer.DialContext(ctx, network, target)
				if dialErr == nil {
					return conn, nil
				}
				lastErr = dialErr
				if ctx.Err() != nil {
					break
				}
			}
			return nil, lastErr
		},
	}

	return &http.Client{
		Timeout:   cfg.RequestTimeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("stopped after 10 redirects")
			}
			if _, err := ValidateTargetURL(req.URL.String(), cfg.AllowPrivateIPs); err != nil {
				return err
			}
			return nil
		},
	}
}

// NormalizeURL resolves raw against base (if non-nil), strips fragments & tracking params,
// normalizes default ports, cleans path, and produces a stable deduplication key.
func NormalizeURL(raw string, base *url.URL) (string, *url.URL, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil, errors.New("empty url")
	}
	if strings.HasPrefix(trimmed, "mailto:") || strings.HasPrefix(trimmed, "tel:") || strings.HasPrefix(trimmed, "javascript:") || strings.HasPrefix(trimmed, "#") {
		return "", nil, errors.New("non-http reference")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", nil, err
	}
	if base != nil {
		parsed = base.ResolveReference(parsed)
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return "", nil, fmt.Errorf("unsupported scheme %q", parsed.Scheme)
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return "", nil, errors.New("empty host")
	}
	port := parsed.Port()
	if (parsed.Scheme == "http" && port == "80") || (parsed.Scheme == "https" && port == "443") || port == "" {
		parsed.Host = host
	} else {
		parsed.Host = net.JoinHostPort(host, port)
	}

	parsed.Fragment = ""
	if parsed.Path == "" {
		parsed.Path = "/"
	} else {
		hadTrailingSlash := len(parsed.Path) > 1 && strings.HasSuffix(parsed.Path, "/")
		cleaned := path.Clean(parsed.Path)
		if !strings.HasPrefix(cleaned, "/") {
			cleaned = "/" + cleaned
		}
		// Keep normalized subpath without trailing slash unless root so /docs and /docs/ dedupe
		if cleaned != "/" && hadTrailingSlash {
			cleaned = strings.TrimRight(cleaned, "/")
		}
		parsed.Path = cleaned
	}

	if parsed.RawQuery != "" {
		q := parsed.Query()
		kept := make([]string, 0, len(q))
		for k := range q {
			lower := strings.ToLower(k)
			if strings.HasPrefix(lower, "utm_") || trackingParams[lower] {
				q.Del(k)
				continue
			}
			kept = append(kept, k)
		}
		sort.Strings(kept)
		parsed.RawQuery = q.Encode()
	}

	return parsed.String(), parsed, nil
}

// IsSameOrigin returns true when candidate shares exact host or www/apex twin with root.
func IsSameOrigin(candidate, root *url.URL) bool {
	if candidate == nil || root == nil {
		return false
	}
	if !strings.EqualFold(candidate.Scheme, root.Scheme) {
		return false
	}
	cHost := strings.TrimPrefix(strings.ToLower(candidate.Hostname()), "www.")
	rHost := strings.TrimPrefix(strings.ToLower(root.Hostname()), "www.")
	if cHost != rHost {
		return false
	}
	return normalizePort(candidate) == normalizePort(root)
}

func normalizePort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	return "80"
}

// IsSkippableAsset identifies binary, media, font, stylesheet, script, or CDN infrastructure URLs.
func IsSkippableAsset(u *url.URL) bool {
	if u == nil {
		return true
	}
	lowerPath := strings.ToLower(u.Path)
	if strings.HasPrefix(lowerPath, "/cdn-cgi/") {
		return true
	}
	ext := strings.ToLower(path.Ext(lowerPath))
	return skipAssetExts[ext]
}

var junkPathPrefixes = []string{
	"/cart",
	"/checkout",
	"/checkouts/",
	"/recommendations/",
	"/orders",
	"/wishlist",
	"/compare",
	"/search",
	"/wp-admin",
	"/wp-json/",
	"/cgi-bin/",
	"/cdn-cgi/",
	"/apps/shopify",
	"/wallets/",
}

var junkExactPaths = map[string]bool{
	"/cart.js":      true,
	"/wp-login.php": true,
}

var junkQueryKeys = map[string]bool{
	"sort_by":          true,
	"sort":             true,
	"orderby":          true,
	"order":            true,
	"q":                true,
	"s":                true,
	"search":           true,
	"pr_prod_strat":    true,
	"pr_rec_id":        true,
	"pr_ref_pid":       true,
	"pr_seq":           true,
	"section_id":       true,
	"preview_theme_id": true,
	"add-to-cart":      true,
	"return_to":        true,
	"variant":          true,
	"currency":         true,
	"country":          true,
	"min_price":        true,
	"max_price":        true,
	"price_min":        true,
	"price_max":        true,
	"filter":           true,
	"view":             true,
	"layout":           true,
}

// IsJunkCrawlURL rejects high-cost storefront, filter, sort, search, and session routes
// that create infinite URL spaces or trigger Shopify/Cloudflare WAF rate-limits without
// offering canonical AI-readiness content. Note: /login, /signin, and /account are intentionally
// allowed so utility noindex auditing works cleanly.
func IsJunkCrawlURL(u *url.URL) bool {
	if u == nil {
		return true
	}
	lowerPath := strings.ToLower(strings.TrimSuffix(u.Path, "/"))
	if lowerPath == "" {
		lowerPath = "/"
	}
	if junkExactPaths[lowerPath] || junkExactPaths[strings.ToLower(u.Path)] {
		return true
	}
	for _, pref := range junkPathPrefixes {
		if strings.HasSuffix(pref, "/") {
			if strings.HasPrefix(lowerPath+"/", pref) {
				return true
			}
		} else if lowerPath == pref || strings.HasPrefix(lowerPath, pref+"/") {
			return true
		}
	}
	if u.RawQuery != "" {
		for k := range u.Query() {
			lk := strings.ToLower(k)
			if junkQueryKeys[lk] || strings.HasPrefix(lk, "filter.") || strings.HasPrefix(lk, "pf_") || strings.HasPrefix(lk, "facet_") {
				return true
			}
		}
	}
	return false
}
