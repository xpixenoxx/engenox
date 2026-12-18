// internal/crawler/extractor.go — HTML5 DOM, metadata, canonical, OpenGraph, JSON-LD, and link extractor.

package crawler

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"golang.org/x/net/html"
)

// ExtractResult contains everything parsed from one HTML response.
type ExtractResult struct {
	Page          PageResult
	DiscoveredURLs []string
}

// ExtractPage parses raw HTML bytes using golang.org/x/net/html and extracts SEO/AI signals.
func ExtractPage(finalURLStr string, body []byte, xRobotsTag string) ExtractResult {
	res := ExtractResult{
		Page: PageResult{
			FinalURL:        finalURLStr,
			CanonicalStatus: "missing",
			XRobotsTag:      strings.TrimSpace(xRobotsTag),
			OpenGraph:       make(map[string]string),
			HTMLBytes:       len(body),
		},
	}

	finalParsed, _ := url.Parse(finalURLStr)
	linkBase := finalParsed

	doc, err := html.Parse(bytes.NewReader(body))
	if err != nil {
		res.Page.Error = fmt.Sprintf("html parse failed: %v", err)
		return res
	}

	// First pass in <head> for <base href> so canonical and internal links resolve accurately
	if baseHref := findBaseHref(doc); baseHref != "" && finalParsed != nil {
		if bParsed, bErr := url.Parse(baseHref); bErr == nil {
			resolved := finalParsed.ResolveReference(bParsed)
			if strings.EqualFold(resolved.Scheme, "http") || strings.EqualFold(resolved.Scheme, "https") {
				linkBase = resolved
			}
		}
	}

	var metaRobotsParts []string
	var visibleWords []string
	var rawLinks []string
	seenLinks := make(map[string]bool)
	seenJSONLDTypes := make(map[string]bool)

	var walk func(n *html.Node, skipText bool)
	walk = func(n *html.Node, skipText bool) {
		if n.Type == html.ElementNode {
			tag := strings.ToLower(n.Data)
			switch tag {
			case "title":
				if res.Page.Title == "" {
					res.Page.Title = collapseWS(nodeText(n))
				}
			case "meta":
				name := strings.ToLower(strings.TrimSpace(attrVal(n, "name")))
				prop := strings.ToLower(strings.TrimSpace(attrVal(n, "property")))
				content := strings.TrimSpace(attrVal(n, "content"))
				if content != "" {
					if name == "description" && res.Page.MetaDescription == "" {
						res.Page.MetaDescription = content
					}
					if name == "robots" || name == "googlebot" || name == "gptbot" {
						metaRobotsParts = append(metaRobotsParts, content)
					}
					if strings.HasPrefix(prop, "og:") {
						res.Page.OpenGraph[prop] = content
					} else if strings.HasPrefix(name, "og:") && res.Page.OpenGraph[name] == "" {
						res.Page.OpenGraph[name] = content
					} else if name == "application-name" && res.Page.OpenGraph["og:site_name"] == "" {
						res.Page.OpenGraph["application-name"] = content
					}
				}
			case "link":
				rel := strings.ToLower(attrVal(n, "rel"))
				href := strings.TrimSpace(attrVal(n, "href"))
				if href != "" && hasRelToken(rel, "canonical") && res.Page.CanonicalURL == "" {
					if normCan, _, cErr := NormalizeURL(href, linkBase); cErr == nil {
						res.Page.CanonicalURL = normCan
						if normFinal, _, fErr := NormalizeURL(finalURLStr, nil); fErr == nil && normCan == normFinal {
							res.Page.CanonicalStatus = "self"
						} else {
							res.Page.CanonicalStatus = "other"
						}
					} else {
						res.Page.CanonicalURL = href
						res.Page.CanonicalStatus = "other"
					}
				}
			case "h1":
				if txt := collapseWS(nodeText(n)); txt != "" {
					res.Page.H1s = append(res.Page.H1s, txt)
				}
			case "h2":
				res.Page.H2Count++
			case "script":
				if strings.EqualFold(strings.TrimSpace(attrVal(n, "type")), "application/ld+json") {
					rawLD := strings.TrimSpace(nodeText(n))
					if rawLD != "" {
						entities, ldTypes, ldErr := parseJSONLD(rawLD)
						if ldErr != "" {
							res.Page.JSONLDErrors = append(res.Page.JSONLDErrors, ldErr)
						}
						for _, t := range ldTypes {
							if !seenJSONLDTypes[t] {
								seenJSONLDTypes[t] = true
								res.Page.JSONLDTypes = append(res.Page.JSONLDTypes, t)
							}
						}
						res.Page.JSONLDEntities = append(res.Page.JSONLDEntities, entities...)
					}
				}
				skipText = true
			case "head", "style", "noscript", "template", "svg":
				skipText = true
			case "a":
				if href := strings.TrimSpace(attrVal(n, "href")); href != "" && linkBase != nil {
					if norm, parsed, nErr := NormalizeURL(href, linkBase); nErr == nil && parsed != nil {
						if IsSameOrigin(parsed, finalParsed) && !IsSkippableAsset(parsed) && !seenLinks[norm] {
							seenLinks[norm] = true
							rawLinks = append(rawLinks, norm)
						}
					}
				}
			}
		} else if n.Type == html.TextNode && !skipText {
			if words := strings.Fields(n.Data); len(words) > 0 {
				visibleWords = append(visibleWords, words...)
			}
		}

		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, skipText)
		}
	}

	walk(doc, false)

	res.Page.WordCount = len(visibleWords)
	excerptLimit := len(visibleWords)
	if excerptLimit > 600 {
		excerptLimit = 600
	}
	res.Page.BodyExcerpt = strings.Join(visibleWords[:excerptLimit], " ")
	res.Page.TextSnippet = truncateRunesWordBoundary(res.Page.BodyExcerpt, 1600)
	res.Page.InternalLinks = len(rawLinks)
	res.Page.MetaRobots = strings.Join(metaRobotsParts, ", ")
	res.Page.NoIndex = hasNoIndexOrNoAI(res.Page.MetaRobots) || hasNoIndexOrNoAI(res.Page.XRobotsTag)
	if len(res.Page.OpenGraph) == 0 {
		res.Page.OpenGraph = nil
	}
	res.DiscoveredURLs = rawLinks
	return res
}

func findBaseHref(doc *html.Node) string {
	var found string
	var visit func(n *html.Node)
	visit = func(n *html.Node) {
		if found != "" {
			return
		}
		if n.Type == html.ElementNode && strings.EqualFold(n.Data, "base") {
			if href := strings.TrimSpace(attrVal(n, "href")); href != "" {
				found = href
				return
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			visit(c)
		}
	}
	visit(doc)
	return found
}

func attrVal(n *html.Node, name string) string {
	for _, a := range n.Attr {
		if strings.EqualFold(a.Key, name) {
			return a.Val
		}
	}
	return ""
}

func hasRelToken(relAttr, target string) bool {
	for _, tok := range strings.Fields(relAttr) {
		if tok == target {
			return true
		}
	}
	return false
}

func nodeText(n *html.Node) string {
	var b strings.Builder
	var visit func(cur *html.Node)
	visit = func(cur *html.Node) {
		if cur.Type == html.TextNode {
			if b.Len() > 0 {
				b.WriteByte(' ')
			}
			b.WriteString(cur.Data)
		}
		for c := cur.FirstChild; c != nil; c = c.NextSibling {
			visit(c)
		}
	}
	visit(n)
	return b.String()
}

func collapseWS(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func hasNoIndexOrNoAI(directive string) bool {
	lower := strings.ToLower(directive)
	return strings.Contains(lower, "noindex") || strings.Contains(lower, "noai") || strings.Contains(lower, "noimageai")
}

func parseJSONLD(raw string) ([]JSONLDEntity, []string, string) {
	var doc any
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return nil, nil, fmt.Sprintf("invalid JSON-LD: %v", err)
	}

	var entities []JSONLDEntity
	var types []string
	seenTypes := make(map[string]bool)

	var collect func(v any, depth int)
	collect = func(v any, depth int) {
		if depth > 6 {
			return
		}
		switch node := v.(type) {
		case []any:
			for _, item := range node {
				collect(item, depth+1)
			}
		case map[string]any:
			if graph, ok := node["@graph"]; ok {
				collect(graph, depth+1)
			}
			tList := normalizeSchemaTypes(extractStringSlice(node["@type"]))
			if len(tList) > 0 {
				for _, t := range tList {
					if !seenTypes[t] {
						seenTypes[t] = true
						types = append(types, t)
					}
				}
				foundingDate := extractFirstString(node["foundingDate"])
				if foundingDate == "" {
					foundingDate = extractFirstString(node["dateCreated"])
				}
				founders := extractPersonNames(node["founder"])
				for _, extra := range extractPersonNames(node["founders"]) {
					founders = appendUniqueCaseInsensitive(founders, extra)
				}
				address := extractPostalAddress(node["address"])
				if address == "" {
					address = extractPostalAddress(node["location"])
				}
				industry := extractFirstStringOrJoin(node["industry"], 3)
				if industry == "" {
					industry = extractFirstStringOrJoin(node["knowsAbout"], 3)
				}
				if industry == "" {
					industry = extractFirstStringOrJoin(node["category"], 3)
				}
				entity := JSONLDEntity{
					Types:             tList,
					Name:              extractFirstString(node["name"]),
					LegalName:         extractFirstString(node["legalName"]),
					AlternateName:     extractFirstString(node["alternateName"]),
					URL:               extractFirstString(node["url"]),
					Description:       extractFirstString(node["description"]),
					Slogan:            extractFirstString(node["slogan"]),
					FoundingDate:      foundingDate,
					Founders:          founders,
					Address:           address,
					NumberOfEmployees: extractEmployeeCount(node["numberOfEmployees"]),
					Industry:          industry,
					SameAs:            extractURLOrStringSlice(node["sameAs"]),
					Logo:              extractLogoURL(node["logo"]),
				}
				entities = append(entities, entity)
			}
			for _, nestedKey := range []string{
				"publisher", "brand", "mainEntity", "author",
				"organization", "provider", "manufacturer", "about",
				"itemListElement", "department", "parentOrganization", "subOrganization",
			} {
				if nested, ok := node[nestedKey]; ok {
					collect(nested, depth+1)
				}
			}
		}
	}

	collect(doc, 0)
	return entities, types, ""
}

func truncateRunesWordBoundary(s string, maxRunes int) string {
	if maxRunes <= 0 || len(s) == 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	cut := string(runes[:maxRunes])
	if lastSpace := strings.LastIndexAny(cut, " \t\r\n"); lastSpace > maxRunes/2 {
		cut = cut[:lastSpace]
	}
	return strings.TrimSpace(cut)
}

func appendUniqueCaseInsensitive(dst []string, val string) []string {
	clean := strings.TrimSpace(val)
	if clean == "" {
		return dst
	}
	for _, existing := range dst {
		if strings.EqualFold(existing, clean) {
			return dst
		}
	}
	return append(dst, clean)
}

func extractPersonNames(v any) []string {
	var out []string
	var visit func(cur any)
	visit = func(cur any) {
		switch x := cur.(type) {
		case string:
			out = appendUniqueCaseInsensitive(out, x)
		case map[string]any:
			if name := extractFirstString(x["name"]); name != "" {
				out = appendUniqueCaseInsensitive(out, name)
			}
		case []any:
			for _, item := range x {
				visit(item)
			}
		}
	}
	visit(v)
	return out
}

func extractPostalAddress(v any) string {
	switch x := v.(type) {
	case string:
		return collapseWS(x)
	case []any:
		for _, item := range x {
			if addr := extractPostalAddress(item); addr != "" {
				return addr
			}
		}
	case map[string]any:
		locality := extractFirstString(x["addressLocality"])
		region := extractFirstString(x["addressRegion"])
		country := extractFirstString(x["addressCountry"])
		if country == "" {
			if cMap, ok := x["addressCountry"].(map[string]any); ok {
				country = extractFirstString(cMap["name"])
			}
		}
		var parts []string
		for _, p := range []string{locality, region, country} {
			if p != "" {
				parts = appendUniqueCaseInsensitive(parts, p)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, ", ")
		}
		if street := extractFirstString(x["streetAddress"]); street != "" {
			return street
		}
		return extractFirstString(x["name"])
	}
	return ""
}

func extractEmployeeCount(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case float64:
		if x > 0 {
			return fmt.Sprintf("%d", int64(x))
		}
	case map[string]any:
		if val := extractEmployeeCount(x["value"]); val != "" {
			return val
		}
		minV := extractEmployeeCount(x["minValue"])
		maxV := extractEmployeeCount(x["maxValue"])
		if minV != "" && maxV != "" {
			return minV + "-" + maxV
		}
		if minV != "" {
			return minV + "+"
		}
	}
	return ""
}

func extractFirstStringOrJoin(v any, maxItems int) string {
	switch x := v.(type) {
	case string:
		return collapseWS(x)
	case map[string]any:
		return extractFirstString(x["name"])
	case []any:
		var out []string
		for _, item := range x {
			if s := extractFirstStringOrJoin(item, 1); s != "" {
				out = appendUniqueCaseInsensitive(out, s)
				if len(out) >= maxItems {
					break
				}
			}
		}
		return strings.Join(out, ", ")
	}
	return ""
}

func normalizeSchemaTypes(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	for _, raw := range in {
		clean := strings.TrimSpace(raw)
		for _, prefix := range []string{"https://schema.org/", "http://schema.org/", "schema:"} {
			if len(clean) >= len(prefix) && strings.EqualFold(clean[:len(prefix)], prefix) {
				clean = clean[len(prefix):]
				break
			}
		}
		clean = strings.TrimSpace(clean)
		if clean != "" {
			out = appendUniqueCaseInsensitive(out, clean)
		}
	}
	return out
}

func extractURLOrStringSlice(v any) []string {
	switch x := v.(type) {
	case string:
		if s := strings.TrimSpace(x); s != "" {
			return []string{s}
		}
	case map[string]any:
		for _, k := range []string{"@id", "url", "sameAs"} {
			if s := extractFirstString(x[k]); s != "" {
				return []string{s}
			}
		}
	case []any:
		var out []string
		for _, item := range x {
			for _, u := range extractURLOrStringSlice(item) {
				out = appendUniqueCaseInsensitive(out, u)
			}
		}
		return out
	}
	return nil
}

func extractStringSlice(v any) []string {
	switch x := v.(type) {
	case string:
		if s := strings.TrimSpace(x); s != "" {
			return []string{s}
		}
	case []any:
		out := make([]string, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	}
	return nil
}

func extractFirstString(v any) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(s)
}

func extractLogoURL(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case map[string]any:
		if u := extractFirstString(x["url"]); u != "" {
			return u
		}
		return extractFirstString(x["contentUrl"])
	}
	return ""
}
