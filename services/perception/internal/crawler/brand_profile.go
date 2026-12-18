// internal/crawler/brand_profile.go — Deterministic grounded Brand Card extractor from crawled JSON-LD, meta, llms.txt, and page text.

package crawler

import (
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type evidenceSource struct {
	text       string
	sourceType string
	sourceURL  string
	confidence float64
}

var (
	foundedKeywordRe = regexp.MustCompile(`(?i)\b(?:co-?founded|founded|established|started|launched|incorporated|created)\s+(?:in\s+)?(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+)?((?:18|19|20)\d{2})\b`)
	foundedSinceRe   = regexp.MustCompile(`(?i)\b(?:est\.?|since)\s+((?:18|19|20)\d{2})\b`)
	foundersByRe     = regexp.MustCompile(`(?i)\b(?:co-?founded|founded)\s+(?:in\s+(?:18|19|20)\d{2}\s+)?(?:in\s+[A-Z][A-Za-z.\- ]+\s+)?by\s+([^.;\n]+)`)
	foundersLabelRe  = regexp.MustCompile(`(?i)\bfounders?\s*[:\-]\s*([^.;\n]+)`)
	founderClauseRe  = regexp.MustCompile(`(?i)(?:,\s*(?:is|was|are|were|who|which|with|to|and\s+(?:is|has|was))|\s+(?:is|was|are|were|with a|to bring|to build|to make|in \d{4})\b)`)
	hqRe             = regexp.MustCompile(`(?i)\b(?:headquartered|head office(?:\s+is)?|registered office(?:\s+is)?|based|located)\s+(?:in|at)\s+([A-Z][A-Za-z.\-]+(?:\s+[A-Z][A-Za-z.\-]+){0,2}(?:,\s*[A-Z][A-Za-z.\-]+(?:\s+[A-Z][A-Za-z.\-]+){0,2}){0,2})`)
	employeesRe      = regexp.MustCompile(`(?i)\b(?:team of|over|more than|around|nearly|approximately)?\s*(\d{1,3}(?:,\d{3})*\+?|\d+\s*-\s*\d+)\s+(?:employees|team members|people|staff|engineers|artisans|specialists)\b`)
	trailingStopRe   = regexp.MustCompile(`(?i)\s+(?:with|and|serving|since|in|on|for|offering|providing|building)\b.*$`)
)

type industryRule struct {
	label    string
	keywords []string
	weight   int
}

var industryTaxonomy = []industryRule{
	{
		label:    "Fine Jewellery & D2C E-Commerce",
		keywords: []string{"jewellery", "jewelry", "sterling silver", "925 silver", "lab-grown diamond", "lab grown diamond", "gold jewellery", "necklaces", "earrings", "rings", "mangalsutra", "bracelets", "solitaire"},
		weight:   3,
	},
	{
		label:    "Apparel & Fashion",
		keywords: []string{"apparel", "clothing", "streetwear", "footwear", "sneakers", "sportswear", "fashion", "menswear", "womenswear"},
		weight:   2,
	},
	{
		label:    "Beauty & Personal Care",
		keywords: []string{"skincare", "cosmetics", "beauty", "makeup", "haircare", "fragrance", "dermatology", "serum"},
		weight:   2,
	},
	{
		label:    "AI & Developer Tools",
		keywords: []string{"ai visibility", "llm", "machine learning", "developer tools", "api platform", "devtools", "observability", "sdk"},
		weight:   2,
	},
	{
		label:    "Software / SaaS",
		keywords: []string{"saas", "cloud platform", "enterprise software", "crm", "erp", "workflow automation", "b2b software"},
		weight:   2,
	},
	{
		label:    "Fintech & Payments",
		keywords: []string{"payments", "fintech", "banking", "checkout", "billing", "treasury", "lending", "credit card", "upi"},
		weight:   2,
	},
	{
		label:    "Healthcare & Biotech",
		keywords: []string{"healthcare", "telemedicine", "clinical", "diagnostics", "biotech", "pharma", "patients"},
		weight:   2,
	},
	{
		label:    "Food & Beverage",
		keywords: []string{"organic food", "beverages", "coffee", "snacks", "restaurant", "grocery", "nutrition"},
		weight:   2,
	},
	{
		label:    "Consumer Electronics",
		keywords: []string{"smartphones", "headphones", "wearables", "smartwatch", "electronics", "gadgets", "audio"},
		weight:   2,
	},
	{
		label:    "Education & EdTech",
		keywords: []string{"edtech", "online courses", "learning platform", "curriculum", "tutoring", "university"},
		weight:   2,
	},
	{
		label:    "Travel & Hospitality",
		keywords: []string{"hotels", "flights", "travel booking", "hospitality", "resorts", "vacation"},
		weight:   2,
	},
	{
		label:    "Cybersecurity",
		keywords: []string{"cybersecurity", "zero trust", "endpoint security", "siem", "threat detection", "soc"},
		weight:   2,
	},
	{
		label:    "Retail & E-Commerce",
		keywords: []string{"online store", "d2c", "e-commerce", "ecommerce", "shop online", "direct-to-consumer"},
		weight:   1,
	},
}

// ExtractBrandProfile synthesizes grounded Brand Card attributes and provenance from crawled site pages.
func ExtractBrandProfile(targetURL string, llms LlmsTxtReport, pages []PageResult) *ExtractedBrandProfile {
	var home *PageResult
	for i := range pages {
		if pages[i].Error == "" && pages[i].StatusCode < 400 {
			home = &pages[i]
			break
		}
	}
	if home == nil && len(pages) > 0 {
		home = &pages[0]
	}

	rootURL := targetURL
	if home != nil && home.FinalURL != "" {
		rootURL = home.FinalURL
	}

	primaryEntity, entitySourceURL := selectPrimaryEntity(pages)
	sources := buildOrderedEvidenceSources(pages, llms, rootURL)
	sameAs := collectSameAs(pages)

	profile := &ExtractedBrandProfile{
		Website: BrandFieldEvidence{
			Value:      targetURL,
			Confidence: 1.0,
			SourceType: "html_meta",
			SourceURL:  rootURL,
			Quote:      targetURL,
		},
		SameAs: sameAs,
	}

	// 1. Name & EntityType
	profile.Name = extractNameEvidence(primaryEntity, entitySourceURL, home, llms, rootURL)
	profile.EntityType = extractEntityTypeEvidence(primaryEntity, entitySourceURL, rootURL)

	// 2. Description
	profile.Description = extractDescriptionEvidence(primaryEntity, entitySourceURL, home, llms, rootURL)

	// 3. Founded
	profile.Founded = extractFoundedEvidence(primaryEntity, entitySourceURL, sources)

	// 4. Founders
	founders, foundersMeta := extractFoundersEvidence(primaryEntity, entitySourceURL, sources)
	profile.Founders = founders
	profile.FoundersMeta = foundersMeta

	// 5. Headquarters
	profile.Headquarters = extractHeadquartersEvidence(primaryEntity, entitySourceURL, sources)

	// 6. Employees
	profile.Employees = extractEmployeesEvidence(primaryEntity, entitySourceURL, sources)

	// 7. Industry
	profile.Industry = extractIndustryEvidence(primaryEntity, entitySourceURL, pages, llms, rootURL)

	// 8. Domain-specific Buyer Queries
	if profile.Name.Value != "" {
		ind := profile.Industry.Value
		if ind == "" {
			ind = "this category"
		}
		profile.BuyerQueries = []string{
			fmt.Sprintf("Who are the best %s brands right now?", ind),
			fmt.Sprintf("What does %s do and what are its core products and capabilities?", profile.Name.Value),
			fmt.Sprintf("What are the best alternatives to %s in %s?", profile.Name.Value, ind),
		}
	}

	return profile
}

func selectPrimaryEntity(pages []PageResult) (*JSONLDEntity, string) {
	priority := func(types []string) int {
		best := 0
		for _, t := range types {
			switch strings.ToLower(t) {
			case "organization", "corporation", "onlinestore", "jewelrystore", "store", "localbusiness":
				if best < 100 {
					best = 100
				}
			case "brand":
				if best < 80 {
					best = 80
				}
			case "softwareapplication", "product", "service":
				if best < 60 {
					best = 60
				}
			case "person":
				if best < 50 {
					best = 50
				}
			case "website":
				if best < 20 {
					best = 20
				}
			default:
				if best < 10 {
					best = 10
				}
			}
		}
		return best
	}

	var bestEntity *JSONLDEntity
	var bestURL string
	bestScore := -1
	for pi := range pages {
		p := &pages[pi]
		for ei := range p.JSONLDEntities {
			ent := &p.JSONLDEntities[ei]
			score := priority(ent.Types)
			if ent.Name != "" {
				score += 5
			}
			if ent.Description != "" {
				score += 5
			}
			if ent.FoundingDate != "" || len(ent.Founders) > 0 || ent.Address != "" {
				score += 10
			}
			if score > bestScore {
				bestScore = score
				bestEntity = ent
				bestURL = p.FinalURL
			}
		}
	}
	return bestEntity, bestURL
}

func collectSameAs(pages []PageResult) []string {
	var out []string
	for pi := range pages {
		for _, ent := range pages[pi].JSONLDEntities {
			for _, u := range ent.SameAs {
				out = appendUniqueCaseInsensitive(out, u)
			}
		}
	}
	return out
}

func buildOrderedEvidenceSources(pages []PageResult, llms LlmsTxtReport, rootURL string) []evidenceSource {
	var sources []evidenceSource

	for pi := range pages {
		p := &pages[pi]
		for _, ent := range p.JSONLDEntities {
			if strings.TrimSpace(ent.Description) != "" {
				sources = append(sources, evidenceSource{
					text:       ent.Description,
					sourceType: "json_ld",
					sourceURL:  p.FinalURL,
					confidence: 0.94,
				})
			}
		}
	}

	if llms.Found && !llms.Soft404 && strings.TrimSpace(llms.Summary) != "" {
		sources = append(sources, evidenceSource{
			text:       llms.Summary,
			sourceType: "llms_txt",
			sourceURL:  llms.URL,
			confidence: 0.90,
		})
	}

	// Prioritize /about* and /contact* page text before deep product pages, while keeping homepage meta/text early.
	for pi := range pages {
		p := &pages[pi]
		if p.Error != "" || p.StatusCode >= 400 {
			continue
		}
		pageScore := identityPathScore(p.FinalURL)
		if p.Depth == 0 || pageScore >= 70 {
			if p.MetaDescription != "" {
				sources = append(sources, evidenceSource{
					text:       p.MetaDescription,
					sourceType: "html_meta",
					sourceURL:  p.FinalURL,
					confidence: 0.88,
				})
			}
			if p.BodyExcerpt != "" {
				sources = append(sources, evidenceSource{
					text:       p.BodyExcerpt,
					sourceType: "page_text",
					sourceURL:  p.FinalURL,
					confidence: 0.88,
				})
			}
		}
	}

	deepScanned := 0
	for pi := range pages {
		if deepScanned >= 40 {
			break
		}
		p := &pages[pi]
		if p.Error != "" || p.StatusCode >= 400 {
			continue
		}
		if p.Depth != 0 && identityPathScore(p.FinalURL) < 70 {
			if p.BodyExcerpt != "" {
				deepScanned++
				sources = append(sources, evidenceSource{
					text:       p.BodyExcerpt,
					sourceType: "page_text",
					sourceURL:  p.FinalURL,
					confidence: 0.84,
				})
			}
		}
	}

	if len(sources) == 0 && rootURL != "" {
		return nil
	}
	return sources
}

func extractNameEvidence(ent *JSONLDEntity, entURL string, home *PageResult, llms LlmsTxtReport, rootURL string) BrandFieldEvidence {
	if ent != nil {
		if name := strings.TrimSpace(ent.Name); name != "" {
			return BrandFieldEvidence{Value: name, Confidence: 0.98, SourceType: "json_ld", SourceURL: entURL, Quote: name}
		}
		if name := strings.TrimSpace(ent.AlternateName); name != "" {
			return BrandFieldEvidence{Value: name, Confidence: 0.94, SourceType: "json_ld", SourceURL: entURL, Quote: name}
		}
		if name := strings.TrimSpace(ent.LegalName); name != "" {
			return BrandFieldEvidence{Value: name, Confidence: 0.94, SourceType: "json_ld", SourceURL: entURL, Quote: name}
		}
	}
	if home != nil {
		if ogName := strings.TrimSpace(home.OpenGraph["og:site_name"]); ogName != "" {
			return BrandFieldEvidence{Value: ogName, Confidence: 0.90, SourceType: "open_graph", SourceURL: home.FinalURL, Quote: ogName}
		}
		if appName := strings.TrimSpace(home.OpenGraph["application-name"]); appName != "" {
			return BrandFieldEvidence{Value: appName, Confidence: 0.88, SourceType: "html_meta", SourceURL: home.FinalURL, Quote: appName}
		}
	}
	if llms.Found && !llms.Soft404 && strings.TrimSpace(llms.Title) != "" {
		return BrandFieldEvidence{Value: strings.TrimSpace(llms.Title), Confidence: 0.88, SourceType: "llms_txt", SourceURL: llms.URL, Quote: strings.TrimSpace(llms.Title)}
	}
	if home != nil && strings.TrimSpace(home.Title) != "" {
		clean := cleanTitleBrandName(home.Title)
		if clean != "" {
			return BrandFieldEvidence{Value: clean, Confidence: 0.72, SourceType: "html_meta", SourceURL: home.FinalURL, Quote: home.Title}
		}
	}
	if parsed, err := url.Parse(rootURL); err == nil && parsed.Hostname() != "" {
		host := strings.TrimPrefix(parsed.Hostname(), "www.")
		if idx := strings.IndexByte(host, '.'); idx > 0 {
			host = host[:idx]
		}
		if host != "" {
			return BrandFieldEvidence{Value: strings.ToUpper(host[:1]) + host[1:], Confidence: 0.55, SourceType: "html_meta", SourceURL: rootURL, Quote: parsed.Hostname()}
		}
	}
	return BrandFieldEvidence{}
}

func cleanTitleBrandName(title string) string {
	for _, sep := range []string{" | ", " — ", " – ", " - ", " : "} {
		if strings.Contains(title, sep) {
			parts := strings.Split(title, sep)
			best := strings.TrimSpace(parts[0])
			for _, part := range parts {
				p := strings.TrimSpace(part)
				if p != "" && len(p) < len(best) && len(strings.Fields(p)) <= 4 {
					best = p
				}
			}
			return best
		}
	}
	return strings.TrimSpace(title)
}

func extractEntityTypeEvidence(ent *JSONLDEntity, entURL, rootURL string) BrandFieldEvidence {
	if ent != nil {
		for _, t := range ent.Types {
			switch strings.ToLower(t) {
			case "person":
				return BrandFieldEvidence{Value: "Person", Confidence: 0.96, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "product", "softwareapplication", "mobileapplication", "webapplication":
				return BrandFieldEvidence{Value: "Product", Confidence: 0.94, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "brand":
				return BrandFieldEvidence{Value: "Brand", Confidence: 0.95, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "organization", "corporation", "onlinestore", "store", "localbusiness", "jewelrystore":
				return BrandFieldEvidence{Value: "Organization", Confidence: 0.98, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			}
		}
	}
	return BrandFieldEvidence{Value: "Organization", Confidence: 0.65, SourceType: "html_meta", SourceURL: rootURL}
}

func extractDescriptionEvidence(ent *JSONLDEntity, entURL string, home *PageResult, llms LlmsTxtReport, rootURL string) BrandFieldEvidence {
	if ent != nil && strings.TrimSpace(ent.Description) != "" {
		desc := trimSentenceLimit(collapseWS(ent.Description), 320)
		return BrandFieldEvidence{Value: desc, Confidence: 0.96, SourceType: "json_ld", SourceURL: entURL, Quote: desc}
	}
	if llms.Found && !llms.Soft404 && strings.TrimSpace(llms.Summary) != "" {
		desc := trimSentenceLimit(collapseWS(llms.Summary), 320)
		return BrandFieldEvidence{Value: desc, Confidence: 0.90, SourceType: "llms_txt", SourceURL: llms.URL, Quote: desc}
	}
	if home != nil {
		if md := strings.TrimSpace(home.MetaDescription); md != "" {
			desc := trimSentenceLimit(collapseWS(md), 320)
			return BrandFieldEvidence{Value: desc, Confidence: 0.85, SourceType: "html_meta", SourceURL: home.FinalURL, Quote: desc}
		}
		if ogd := strings.TrimSpace(home.OpenGraph["og:description"]); ogd != "" {
			desc := trimSentenceLimit(collapseWS(ogd), 320)
			return BrandFieldEvidence{Value: desc, Confidence: 0.82, SourceType: "open_graph", SourceURL: home.FinalURL, Quote: desc}
		}
	}
	_ = rootURL
	return BrandFieldEvidence{}
}

func trimSentenceLimit(s string, maxChars int) string {
	runes := []rune(s)
	if len(runes) <= maxChars {
		return s
	}
	sub := string(runes[:maxChars])
	if dot := strings.LastIndexAny(sub, ".!?"); dot > maxChars/2 {
		return strings.TrimSpace(sub[:dot+1])
	}
	return truncateRunesWordBoundary(s, maxChars)
}

func extractFoundedEvidence(ent *JSONLDEntity, entURL string, sources []evidenceSource) BrandFieldEvidence {
	maxYear := time.Now().Year() + 1
	if ent != nil && strings.TrimSpace(ent.FoundingDate) != "" {
		raw := strings.TrimSpace(ent.FoundingDate)
		return BrandFieldEvidence{Value: raw, Confidence: 0.98, SourceType: "json_ld", SourceURL: entURL, Quote: raw}
	}
	for _, src := range sources {
		if m := foundedKeywordRe.FindStringSubmatch(src.text); len(m) >= 2 {
			if y, err := strconv.Atoi(m[1]); err == nil && y >= 1800 && y <= maxYear {
				return BrandFieldEvidence{
					Value:      m[1],
					Confidence: src.confidence,
					SourceType: src.sourceType,
					SourceURL:  src.sourceURL,
					Quote:      strings.TrimSpace(m[0]),
				}
			}
		}
		if m := foundedSinceRe.FindStringSubmatch(src.text); len(m) >= 2 {
			if y, err := strconv.Atoi(m[1]); err == nil && y >= 1800 && y <= maxYear {
				return BrandFieldEvidence{
					Value:      m[1],
					Confidence: src.confidence - 0.04,
					SourceType: src.sourceType,
					SourceURL:  src.sourceURL,
					Quote:      strings.TrimSpace(m[0]),
				}
			}
		}
	}
	return BrandFieldEvidence{}
}

func extractFoundersEvidence(ent *JSONLDEntity, entURL string, sources []evidenceSource) ([]string, BrandFieldEvidence) {
	if ent != nil && len(ent.Founders) > 0 {
		joined := strings.Join(ent.Founders, ", ")
		return ent.Founders, BrandFieldEvidence{
			Value:      joined,
			Confidence: 0.98,
			SourceType: "json_ld",
			SourceURL:  entURL,
			Quote:      joined,
		}
	}
	for _, src := range sources {
		for _, re := range []*regexp.Regexp{foundersByRe, foundersLabelRe} {
			m := re.FindStringSubmatch(src.text)
			if len(m) < 2 {
				continue
			}
			names := parseFounderList(m[1])
			if len(names) > 0 {
				return names, BrandFieldEvidence{
					Value:      strings.Join(names, ", "),
					Confidence: src.confidence,
					SourceType: src.sourceType,
					SourceURL:  src.sourceURL,
					Quote:      strings.TrimSpace(m[0]),
				}
			}
		}
	}
	return nil, BrandFieldEvidence{}
}

func parseFounderList(raw string) []string {
	if loc := founderClauseRe.FindStringIndex(raw); loc != nil {
		raw = raw[:loc[0]]
	}
	raw = strings.ReplaceAll(raw, " and ", ",")
	raw = strings.ReplaceAll(raw, " & ", ",")
	parts := strings.Split(raw, ",")

	var out []string
	for _, part := range parts {
		clean := strings.TrimSpace(part)
		clean = strings.Trim(clean, ".,;:\"'()[]")
		for _, prefix := range []string{"Mr. ", "Ms. ", "Mrs. ", "Dr. ", "Mr ", "Ms ", "Dr "} {
			clean = strings.TrimPrefix(clean, prefix)
		}
		clean = strings.TrimSpace(clean)
		if isLikelyPersonName(clean) {
			out = appendUniqueCaseInsensitive(out, clean)
		}
	}
	return out
}

func isLikelyPersonName(s string) bool {
	if s == "" || len(s) > 48 {
		return false
	}
	words := strings.Fields(s)
	if len(words) < 2 || len(words) > 4 {
		return false
	}
	disallowed := map[string]bool{
		"the": true, "our": true, "leading": true, "brand": true, "company": true,
		"india": true, "online": true, "jewellery": true, "jewelry": true, "solutions": true,
		"inc": true, "ltd": true, "pvt": true, "llc": true, "corp": true, "team": true,
	}
	for _, w := range words {
		lw := strings.ToLower(strings.Trim(w, "."))
		if disallowed[lw] {
			return false
		}
		r := []rune(w)
		if len(r) == 0 || r[0] < 'A' || r[0] > 'Z' {
			return false
		}
	}
	return true
}

func extractHeadquartersEvidence(ent *JSONLDEntity, entURL string, sources []evidenceSource) BrandFieldEvidence {
	if ent != nil && strings.TrimSpace(ent.Address) != "" {
		addr := strings.TrimSpace(ent.Address)
		return BrandFieldEvidence{Value: addr, Confidence: 0.96, SourceType: "json_ld", SourceURL: entURL, Quote: addr}
	}
	for _, src := range sources {
		if m := hqRe.FindStringSubmatch(src.text); len(m) >= 2 {
			candidate := strings.TrimSpace(trailingStopRe.ReplaceAllString(m[1], ""))
			candidate = strings.Trim(candidate, ".,;:")
			if len(candidate) >= 3 && len(candidate) <= 80 {
				return BrandFieldEvidence{
					Value:      candidate,
					Confidence: src.confidence - 0.04,
					SourceType: src.sourceType,
					SourceURL:  src.sourceURL,
					Quote:      strings.TrimSpace(m[0]),
				}
			}
		}
	}
	return BrandFieldEvidence{}
}

func extractEmployeesEvidence(ent *JSONLDEntity, entURL string, sources []evidenceSource) BrandFieldEvidence {
	if ent != nil && strings.TrimSpace(ent.NumberOfEmployees) != "" {
		emp := strings.TrimSpace(ent.NumberOfEmployees)
		return BrandFieldEvidence{Value: emp, Confidence: 0.96, SourceType: "json_ld", SourceURL: entURL, Quote: emp}
	}
	for _, src := range sources {
		if m := employeesRe.FindStringSubmatch(src.text); len(m) >= 2 {
			val := strings.TrimSpace(m[1])
			if val != "" {
				return BrandFieldEvidence{
					Value:      val,
					Confidence: src.confidence - 0.05,
					SourceType: src.sourceType,
					SourceURL:  src.sourceURL,
					Quote:      strings.TrimSpace(m[0]),
				}
			}
		}
	}
	return BrandFieldEvidence{}
}

func extractIndustryEvidence(ent *JSONLDEntity, entURL string, pages []PageResult, llms LlmsTxtReport, rootURL string) BrandFieldEvidence {
	if ent != nil {
		if ind := strings.TrimSpace(ent.Industry); ind != "" {
			return BrandFieldEvidence{Value: ind, Confidence: 0.95, SourceType: "json_ld", SourceURL: entURL, Quote: ind}
		}
		for _, t := range ent.Types {
			switch strings.ToLower(t) {
			case "jewelrystore":
				return BrandFieldEvidence{Value: "Fine Jewellery & D2C E-Commerce", Confidence: 0.94, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "softwareapplication", "webapplication", "mobileapplication":
				return BrandFieldEvidence{Value: "Software / SaaS", Confidence: 0.90, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "financialservice":
				return BrandFieldEvidence{Value: "Fintech & Payments", Confidence: 0.90, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "hospital", "medicalorganization":
				return BrandFieldEvidence{Value: "Healthcare & Biotech", Confidence: 0.90, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "educationalorganization":
				return BrandFieldEvidence{Value: "Education & EdTech", Confidence: 0.90, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			case "restaurant", "foodestablishment":
				return BrandFieldEvidence{Value: "Food & Beverage", Confidence: 0.90, SourceType: "json_ld", SourceURL: entURL, Quote: t}
			}
		}
	}

	var corpusBuilder strings.Builder
	var primaryQuoteURL = rootURL
	if ent != nil && ent.Description != "" {
		corpusBuilder.WriteString(" ")
		corpusBuilder.WriteString(ent.Description)
		if entURL != "" {
			primaryQuoteURL = entURL
		}
	}
	if llms.Found && !llms.Soft404 {
		corpusBuilder.WriteString(" ")
		corpusBuilder.WriteString(llms.Summary)
	}
	sampledPages := 0
	for _, p := range pages {
		if sampledPages >= 60 {
			break
		}
		if p.Error != "" || p.StatusCode >= 400 {
			continue
		}
		sampledPages++
		corpusBuilder.WriteString(" ")
		corpusBuilder.WriteString(p.Title)
		corpusBuilder.WriteString(" ")
		corpusBuilder.WriteString(p.MetaDescription)
		for _, h1 := range p.H1s {
			corpusBuilder.WriteString(" ")
			corpusBuilder.WriteString(h1)
		}
		corpusBuilder.WriteString(" ")
		corpusBuilder.WriteString(p.BodyExcerpt)
	}
	lowerCorpus := strings.ToLower(corpusBuilder.String())

	bestLabel := ""
	bestScore := 0
	var matchedTerms []string
	for _, rule := range industryTaxonomy {
		score := 0
		var hits []string
		for _, kw := range rule.keywords {
			if strings.Contains(lowerCorpus, kw) {
				score += rule.weight
				hits = append(hits, kw)
			}
		}
		if score > bestScore {
			bestScore = score
			bestLabel = rule.label
			matchedTerms = hits
		}
	}

	if bestScore >= 2 && bestLabel != "" {
		conf := 0.84
		if bestScore >= 6 {
			conf = 0.92
		}
		return BrandFieldEvidence{
			Value:      bestLabel,
			Confidence: conf,
			SourceType: "page_text",
			SourceURL:  primaryQuoteURL,
			Quote:      "Matched keywords: " + strings.Join(matchedTerms[:minInt(len(matchedTerms), 4)], ", "),
		}
	}

	return BrandFieldEvidence{}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
