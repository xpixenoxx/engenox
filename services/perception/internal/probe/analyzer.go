// internal/probe/analyzer.go — Citation URL verification, entity stance detection,
// and exact 95% Wilson score confidence intervals for multi-sample surface probes.

package probe

import (
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
)

var rawURLPattern = regexp.MustCompile(`https?://[^\s<>"'\)\]]+`)

// AllSupportedSurfaces lists the five canonical AI answer surfaces in probe fan-out order.
var AllSupportedSurfaces = []entityv1.Surface{
	entityv1.Surface_SURFACE_CHATGPT,
	entityv1.Surface_SURFACE_PERPLEXITY,
	entityv1.Surface_SURFACE_GEMINI,
	entityv1.Surface_SURFACE_CLAUDE,
	entityv1.Surface_SURFACE_GROK,
}

// SurfaceShortName converts an entityv1.Surface enum into its clean UI label (e.g. "CHATGPT").
func SurfaceShortName(s entityv1.Surface) string {
	switch s {
	case entityv1.Surface_SURFACE_CHATGPT:
		return "CHATGPT"
	case entityv1.Surface_SURFACE_PERPLEXITY:
		return "PERPLEXITY"
	case entityv1.Surface_SURFACE_GEMINI:
		return "GEMINI"
	case entityv1.Surface_SURFACE_GROK:
		return "GROK"
	case entityv1.Surface_SURFACE_CLAUDE:
		return "CLAUDE"
	default:
		return "CHATGPT"
	}
}

// ParseSurfaceName resolves a short or full surface name ("PERPLEXITY" or "SURFACE_PERPLEXITY").
func ParseSurfaceName(raw string) (entityv1.Surface, bool) {
	cleaned := strings.ToUpper(strings.TrimSpace(raw))
	cleaned = strings.TrimPrefix(cleaned, "SURFACE_")
	switch cleaned {
	case "CHATGPT", "OPENAI":
		return entityv1.Surface_SURFACE_CHATGPT, true
	case "PERPLEXITY":
		return entityv1.Surface_SURFACE_PERPLEXITY, true
	case "GEMINI", "GOOGLE":
		return entityv1.Surface_SURFACE_GEMINI, true
	case "GROK", "XAI":
		return entityv1.Surface_SURFACE_GROK, true
	case "CLAUDE", "ANTHROPIC":
		return entityv1.Surface_SURFACE_CLAUDE, true
	default:
		return entityv1.Surface_SURFACE_UNSPECIFIED, false
	}
}

// ExtractURLs extracts and deduplicates valid HTTP/HTTPS URLs from free-form answer text.
func ExtractURLs(text string) []string {
	if text == "" {
		return nil
	}
	matches := rawURLPattern.FindAllString(text, -1)
	if len(matches) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		cleaned := strings.TrimRight(m, ".,;:!?)]>'\"`")
		parsed, err := url.Parse(cleaned)
		if err != nil || parsed.Host == "" {
			continue
		}
		if !seen[cleaned] {
			seen[cleaned] = true
			out = append(out, cleaned)
		}
	}
	return out
}

// MergeUniqueURLs merges explicit provider citation URLs with inline answer URLs.
func MergeUniqueURLs(groups ...[]string) []string {
	seen := make(map[string]bool)
	var out []string
	for _, grp := range groups {
		for _, raw := range grp {
			cleaned := strings.TrimRight(strings.TrimSpace(raw), ".,;:!?)]>'\"`")
			if cleaned == "" {
				continue
			}
			parsed, err := url.Parse(cleaned)
			if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
				continue
			}
			if !seen[cleaned] {
				seen[cleaned] = true
				out = append(out, cleaned)
			}
		}
	}
	return out
}

// VerifyBrandCitation deduplicates cited URLs and verifies whether any cited URL belongs
// to the target brand's canonical website domain (matching exact host or subdomain).
func VerifyBrandCitation(citedURLs []string, brandWebsite string) (brandCited bool, deduped []string) {
	deduped = MergeUniqueURLs(citedURLs)
	if len(deduped) == 0 {
		return false, nil
	}
	brandHost := canonicalHost(brandWebsite)
	if brandHost == "" {
		// When no brand domain is specified, any verified external citation counts.
		return len(deduped) > 0, deduped
	}
	for _, raw := range deduped {
		h := canonicalHost(raw)
		if h == brandHost || strings.HasSuffix(h, "."+brandHost) {
			return true, deduped
		}
	}
	return false, deduped
}

func canonicalHost(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	if !strings.Contains(trimmed, "://") {
		trimmed = "https://" + trimmed
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	return strings.TrimPrefix(host, "www.")
}

// BrandIdentityContext carries authoritative brand identity attributes used to
// disambiguate homonyms (e.g. GIVA Jewellery vs Giva, Inc. Cloud SaaS) before
// classifying evaluative stance.
type BrandIdentityContext struct {
	Name        string
	Website     string
	Description string
	Industry    string
	Founded     string
	HQ          string
	Founders    []string
}

// StanceAnalysisResult captures entity disambiguation outcome, span-grounded
// mentions, canonical Stance enum/label, and an audit reason.
type StanceAnalysisResult struct {
	Mentions       []*entityv1.MentionRef
	StanceEnum     entityv1.Stance
	StanceLabel    string // "POSITIVE" | "NEUTRAL" | "NEGATIVE" | "MISREPRESENTED" | "OMITTED"
	EntityResolved bool
	Reason         string
}

var (
	positiveCueWords = []string{
		"strong reputation", "award-winning", "enterprise-grade", "high-quality",
		"well-regarded", "top-rated", "leading", "trusted", "reliable", "recommended",
		"praised", "reputable", "popular", "acclaimed", "innovative", "standout", "preferred",
	}
	negativeCueWords = []string{
		"low-quality", "untrustworthy", "unreliable", "outdated", "deprecated",
		"controversial", "poor", "avoid", "broken", "scam", "fraud", "complaints",
		"lawsuit", "breach", "misleading", "criticized", "overpriced", "inferior",
		"weak", "disappointing", "backlash",
	}
	entityConfusionCues = []string{
		"slight misspelling", "might be a misspelling", "likely refers to",
		"likely candidates or confusions", "did you mean", "may be confused with",
		"often confused with", "refers to one of the following",
		"different companies named", "multiple companies named", "several companies named",
		"share the same name", "share the name", "disambiguation",
	}
	nonRecognitionCues = []string{
		"no widely recognized", "no known company", "no company named",
		"not a recognized", "does not exist", "no information about",
		"cannot find any information", "do not have information about",
		"don't have information about", "no record of", "no prominent",
		"could not find any",
	}
	multiEntityDisambigRe = regexp.MustCompile(
		`(?i)\b(?:two|three|several|multiple|different|distinct)\s+(?:well-known\s+|major\s+|notable\s+|different\s+|distinct\s+)?(?:companies|brands|entities|organizations|businesses)\s+(?:named|called|known as|sharing)`,
	)
	foundedYearExtractRe = regexp.MustCompile(
		`(?i)(?:founded|established|incorporated|started|launched)\s+(?:in|on)?\s*\b((?:19|20)\d{2})\b`,
	)
	// Strip non-evaluative idioms before scanning evaluative cues.
	idiomNeutralPatterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)\bbest\s+(?:matches|matched|matching|known|effort|efforts|practice|practices|guess|guesses)\b`),
		regexp.MustCompile(`(?i)\b(?:at\s+best|to\s+the\s+best\s+of)\b`),
		regexp.MustCompile(`(?i)\bleading\s+to\b`),
		regexp.MustCompile(`(?i)\bon\s+top\s+of\b`),
	}
	negationTokens = map[string]bool{
		"not": true, "never": true, "no": true, "isn't": true, "aren't": true,
		"wasn't": true, "weren't": true, "doesn't": true, "don't": true, "didn't": true,
		"cannot": true, "can't": true, "hardly": true, "rarely": true,
		"without": true, "far": true, "lacks": true, "lacking": true,
	}
	distinctIndustryMarkers = []string{
		"saas", "itsm", "help desk", "ticketing", "cloud software", "healthcare",
		"hospital", "pharmaceutical", "banking", "fintech", "automotive", "restaurant",
		"real estate", "airline", "law firm", "university", "crypto", "blockchain",
		"gaming", "jewellery", "jewelry", "ecommerce", "retail", "cybersecurity",
	}
	identityStopwords = map[string]bool{
		"the": true, "and": true, "for": true, "with": true, "that": true, "this": true,
		"from": true, "into": true, "your": true, "their": true, "company": true,
		"brand": true, "inc": true, "llc": true, "ltd": true, "pvt": true, "private": true,
		"limited": true, "corp": true, "corporation": true, "solutions": true,
		"official": true, "website": true, "online": true, "global": true, "services": true,
		"products": true, "platform": true, "india": true, "usa": true, "com": true, "www": true,
	}
)

var (
	positiveCueRegexes = compileCueRegexes(positiveCueWords)
	negativeCueRegexes = compileCueRegexes(negativeCueWords)
)

type compiledCue struct {
	word string
	re   *regexp.Regexp
}

func compileCueRegexes(words []string) []compiledCue {
	out := make([]compiledCue, 0, len(words))
	for _, w := range words {
		out = append(out, compiledCue{
			word: w,
			re:   regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(w) + `\b`),
		})
	}
	return out
}

// AnalyzeBrandStance executes two-stage evaluation aligned with 06_DOMAIN_MODEL.md:
// Stage 1 resolves whether the AI answer actually refers to the target brand (detecting
// homonym confusion, wrong founding years, or incompatible industries as MISREPRESENTED);
// Stage 2 classifies evaluative sentiment on resolved brand sentences with word boundaries,
// non-evaluative idiom filtering, and negation handling.
func AnalyzeBrandStance(
	answerText string,
	brand BrandIdentityContext,
	surface entityv1.Surface,
) StanceAnalysisResult {
	cleanBrand := strings.TrimSpace(brand.Name)
	if cleanBrand == "" || strings.TrimSpace(answerText) == "" {
		return StanceAnalysisResult{
			StanceEnum:  entityv1.Stance_STANCE_OMITTED,
			StanceLabel: "OMITTED",
			Reason:      "empty brand name or answer text",
		}
	}

	lowerText := strings.ToLower(answerText)

	// Stage 1a: Explicit entity confusion or misspelling cues -> MISREPRESENTED.
	for _, cue := range entityConfusionCues {
		if strings.Contains(lowerText, cue) {
			return StanceAnalysisResult{
				StanceEnum:  entityv1.Stance_STANCE_MISREPRESENTED,
				StanceLabel: "MISREPRESENTED",
				Reason:      "AI answer expressed entity confusion or misspelling (" + cue + ")",
			}
		}
	}

	// Check multi-entity disambiguation framing ("two well-known companies named Giva").
	resolvedScopeText := answerText
	scopeOffset := 0
	if multiEntityDisambigRe.MatchString(answerText) {
		firstSec, otherSecs := splitFirstNumberedSection(answerText)
		if firstSec != "" && sectionMatchesBrandIdentity(firstSec, brand) && !sectionHasWrongFoundedYear(firstSec, brand) {
			// Primary section matches the verified brand: restrict stance analysis ONLY to that section.
			if idx := strings.Index(answerText, firstSec); idx >= 0 {
				resolvedScopeText = firstSec
				scopeOffset = idx
			}
		} else {
			_ = otherSecs
			return StanceAnalysisResult{
				StanceEnum:  entityv1.Stance_STANCE_MISREPRESENTED,
				StanceLabel: "MISREPRESENTED",
				Reason:      "AI split into multiple namesake companies and led with a different entity",
			}
		}
	}

	// Stage 1b: Explicit non-recognition cues -> OMITTED.
	lowerScope := strings.ToLower(resolvedScopeText)
	for _, cue := range nonRecognitionCues {
		if strings.Contains(lowerScope, cue) {
			return StanceAnalysisResult{
				StanceEnum:  entityv1.Stance_STANCE_OMITTED,
				StanceLabel: "OMITTED",
				Reason:      "AI stated it does not recognize the brand",
			}
		}
	}

	// Stage 1c: Whole-word occurrence check for target brand name.
	brandRe := regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(cleanBrand) + `\b`)
	brandSpans := brandRe.FindAllStringIndex(resolvedScopeText, -1)
	if len(brandSpans) == 0 {
		return StanceAnalysisResult{
			StanceEnum:  entityv1.Stance_STANCE_OMITTED,
			StanceLabel: "OMITTED",
			Reason:      "brand name not mentioned in AI answer",
		}
	}

	// Stage 1d: Verify factual identity when single-entity answer describes wrong year or incompatible industry.
	brandHost := canonicalHost(brand.Website)
	citesBrandDomain := brandHost != "" && strings.Contains(lowerScope, brandHost)

	if badYear, expectedYear := findContradictedFoundingYear(resolvedScopeText, brand.Founded); badYear != "" && !citesBrandDomain {
		return StanceAnalysisResult{
			StanceEnum:  entityv1.Stance_STANCE_MISREPRESENTED,
			StanceLabel: "MISREPRESENTED",
			Reason:      "AI cited wrong founding year (" + badYear + " vs Brand Card " + expectedYear + ")",
		}
	}

	identityTokens := extractIdentityTokens(brand)
	if len(identityTokens) >= 2 && !citesBrandDomain && len(resolvedScopeText) >= 80 {
		overlap := countIdentityOverlap(identityTokens, lowerScope)
		if overlap == 0 && hasDistinctOtherIndustry(lowerScope, identityTokens) {
			return StanceAnalysisResult{
				StanceEnum:  entityv1.Stance_STANCE_MISREPRESENTED,
				StanceLabel: "MISREPRESENTED",
				Reason:      "AI described a different industry/entity than the verified Brand Card",
			}
		}
	}

	// Stage 2: Sentence-scoped evaluative stance scoring on resolved brand mentions.
	sentences := splitSentencesWithSpans(resolvedScopeText)
	targetSentenceIdxs := make([]int, 0, len(sentences))
	seenSentIdx := make(map[int]bool)

	for sIdx, s := range sentences {
		if brandRe.MatchString(s.text) {
			if !seenSentIdx[sIdx] {
				seenSentIdx[sIdx] = true
				targetSentenceIdxs = append(targetSentenceIdxs, sIdx)
			}
			// Include up to 1 immediately following pronoun continuation sentence.
			if sIdx+1 < len(sentences) && !seenSentIdx[sIdx+1] && startsWithBrandPronoun(sentences[sIdx+1].text) {
				seenSentIdx[sIdx+1] = true
				targetSentenceIdxs = append(targetSentenceIdxs, sIdx+1)
			}
		}
	}

	posTotal, negTotal := 0, 0
	for _, sIdx := range targetSentenceIdxs {
		p, n := scoreSentenceSentiment(sentences[sIdx].text)
		posTotal += p
		negTotal += n
	}

	var mentions []*entityv1.MentionRef
	entityID := slugifyBrand(cleanBrand)
	for _, span := range brandSpans {
		absStart := scopeOffset + span[0]
		absEnd := scopeOffset + span[1]
		sentStance := entityv1.Stance_STANCE_NEUTRAL
		for _, s := range sentences {
			if span[0] >= s.start && span[0] < s.end {
				p, n := scoreSentenceSentiment(s.text)
				if n > p {
					sentStance = entityv1.Stance_STANCE_NEGATIVE
				} else if p > n {
					sentStance = entityv1.Stance_STANCE_POSITIVE
				}
				break
			}
		}
		rank := detectListRank(answerText[:absEnd])
		mentions = append(mentions, &entityv1.MentionRef{
			EntityId:   entityID,
			EntityName: answerText[absStart:absEnd],
			Surface:    surface,
			Stance:     sentStance,
			SpanStart:  int32(absStart),
			SpanEnd:    int32(absEnd),
			RankedAt:   int32(rank),
		})
	}

	if negTotal > posTotal {
		return StanceAnalysisResult{
			Mentions:       mentions,
			StanceEnum:     entityv1.Stance_STANCE_NEGATIVE,
			StanceLabel:    "NEGATIVE",
			EntityResolved: true,
			Reason:         "resolved brand criticized with negative evaluative cues (" + strconv.Itoa(negTotal) + " neg vs " + strconv.Itoa(posTotal) + " pos)",
		}
	}
	if posTotal > negTotal {
		return StanceAnalysisResult{
			Mentions:       mentions,
			StanceEnum:     entityv1.Stance_STANCE_POSITIVE,
			StanceLabel:    "POSITIVE",
			EntityResolved: true,
			Reason:         "resolved brand endorsed with positive evaluative cues (" + strconv.Itoa(posTotal) + " pos vs " + strconv.Itoa(negTotal) + " neg)",
		}
	}
	return StanceAnalysisResult{
		Mentions:       mentions,
		StanceEnum:     entityv1.Stance_STANCE_NEUTRAL,
		StanceLabel:    "NEUTRAL",
		EntityResolved: true,
		Reason:         "resolved brand described factually without editorial bias",
	}
}

// AnalyzeMentionsAndStance locates brand mentions in verbatim answer text, determines list
// rank when numbered bullets are used, and classifies entity stance.
func AnalyzeMentionsAndStance(
	answerText string,
	brandName string,
	surface entityv1.Surface,
) ([]*entityv1.MentionRef, entityv1.Stance, string) {
	res := AnalyzeBrandStance(answerText, BrandIdentityContext{Name: brandName}, surface)
	return res.Mentions, res.StanceEnum, res.StanceLabel
}

func classifyWindowStance(window string) (entityv1.Stance, string) {
	posScore, negScore := scoreSentenceSentiment(window)
	if negScore > posScore {
		return entityv1.Stance_STANCE_NEGATIVE, "NEGATIVE"
	}
	if posScore > negScore {
		return entityv1.Stance_STANCE_POSITIVE, "POSITIVE"
	}
	return entityv1.Stance_STANCE_NEUTRAL, "NEUTRAL"
}

func scoreSentenceSentiment(sentence string) (posScore, negScore int) {
	cleaned := sentence
	for _, pat := range idiomNeutralPatterns {
		cleaned = pat.ReplaceAllString(cleaned, " ")
	}
	lower := strings.ToLower(cleaned)

	for _, cue := range positiveCueRegexes {
		locs := cue.re.FindAllStringIndex(lower, -1)
		for _, loc := range locs {
			if hasPreCueNegation(lower[:loc[0]]) {
				negScore++
			} else {
				posScore++
			}
		}
	}
	for _, cue := range negativeCueRegexes {
		locs := cue.re.FindAllStringIndex(lower, -1)
		for _, loc := range locs {
			if !hasPreCueNegation(lower[:loc[0]]) {
				negScore++
			}
		}
	}
	return posScore, negScore
}

func hasPreCueNegation(prefix string) bool {
	fields := strings.FieldsFunc(prefix, func(r rune) bool {
		return unicode.IsSpace(r) || strings.ContainsRune(",.;:!?()[]{}\"*", r)
	})
	if len(fields) == 0 {
		return false
	}
	start := len(fields) - 3
	if start < 0 {
		start = 0
	}
	for _, tok := range fields[start:] {
		if negationTokens[strings.ToLower(tok)] {
			return true
		}
	}
	return false
}

type sentenceSpan struct {
	text  string
	start int
	end   int
}

func splitSentencesWithSpans(text string) []sentenceSpan {
	var out []sentenceSpan
	segStart := 0
	n := len(text)
	for i := 0; i < n; i++ {
		ch := text[i]
		isBreak := ch == '\n'
		if !isBreak && (ch == '.' || ch == '!' || ch == '?') {
			if i+1 == n || text[i+1] == ' ' || text[i+1] == '\n' || text[i+1] == '\r' || text[i+1] == '\t' {
				isBreak = true
			}
		}
		if isBreak {
			end := i + 1
			seg := strings.TrimSpace(text[segStart:end])
			if seg != "" {
				out = append(out, sentenceSpan{text: seg, start: segStart, end: end})
			}
			segStart = end
		}
	}
	if segStart < n {
		seg := strings.TrimSpace(text[segStart:n])
		if seg != "" {
			out = append(out, sentenceSpan{text: seg, start: segStart, end: n})
		}
	}
	return out
}

func startsWithBrandPronoun(sentence string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(sentence))
	prefixes := []string{"it ", "it's ", "its ", "they ", "the company ", "the brand ", "this platform ", "this company "}
	for _, p := range prefixes {
		if strings.HasPrefix(trimmed, p) {
			return true
		}
	}
	return false
}

var sectionOneMarkerRe = regexp.MustCompile(`(?m)(?:^|\s)(?:#{1,4}\s*1\.|\*\*1\.|1\.)\s+`)
var sectionTwoMarkerRe = regexp.MustCompile(`(?m)(?:^|\s)(?:#{1,4}\s*2\.|\*\*2\.|2\.)\s+`)

func splitFirstNumberedSection(text string) (first string, rest string) {
	loc1 := sectionOneMarkerRe.FindStringIndex(text)
	if loc1 == nil {
		return "", ""
	}
	after1 := text[loc1[0]:]
	loc2 := sectionTwoMarkerRe.FindStringIndex(after1)
	if loc2 == nil || loc2[0] <= 10 {
		return after1, ""
	}
	return after1[:loc2[0]], after1[loc2[0]:]
}

func sectionMatchesBrandIdentity(section string, brand BrandIdentityContext) bool {
	lowerSec := strings.ToLower(section)
	if host := canonicalHost(brand.Website); host != "" && strings.Contains(lowerSec, host) {
		return true
	}
	tokens := extractIdentityTokens(brand)
	if len(tokens) > 0 && countIdentityOverlap(tokens, lowerSec) > 0 {
		return true
	}
	if y := extractFourDigitYear(brand.Founded); y != "" && strings.Contains(lowerSec, y) {
		return true
	}
	for _, founder := range brand.Founders {
		f := strings.ToLower(strings.TrimSpace(founder))
		if len(f) >= 3 && strings.Contains(lowerSec, f) {
			return true
		}
	}
	return false
}

func sectionHasWrongFoundedYear(section string, brand BrandIdentityContext) bool {
	badYear, _ := findContradictedFoundingYear(section, brand.Founded)
	return badYear != ""
}

func findContradictedFoundingYear(text, brandFounded string) (foundYear, expectedYear string) {
	expectedYear = extractFourDigitYear(brandFounded)
	if expectedYear == "" {
		return "", ""
	}
	matches := foundedYearExtractRe.FindAllStringSubmatch(text, -1)
	if len(matches) == 0 {
		return "", ""
	}
	mentionsExpected := false
	firstMismatch := ""
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		y := m[1]
		if y == expectedYear {
			mentionsExpected = true
		} else if firstMismatch == "" {
			firstMismatch = y
		}
	}
	if !mentionsExpected && firstMismatch != "" {
		return firstMismatch, expectedYear
	}
	return "", ""
}

func extractFourDigitYear(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 4 {
		return ""
	}
	for i := 0; i+4 <= len(trimmed); i++ {
		sub := trimmed[i : i+4]
		if (sub[:2] == "19" || sub[:2] == "20") && sub[2] >= '0' && sub[2] <= '9' && sub[3] >= '0' && sub[3] <= '9' {
			return sub
		}
	}
	return ""
}

func extractIdentityTokens(brand BrandIdentityContext) []string {
	brandLower := strings.ToLower(strings.TrimSpace(brand.Name))
	rawFields := []string{brand.Description, brand.Industry, brand.HQ}
	rawFields = append(rawFields, brand.Founders...)
	if host := canonicalHost(brand.Website); host != "" {
		parts := strings.Split(host, ".")
		if len(parts) > 0 && parts[0] != "" {
			rawFields = append(rawFields, parts[0])
		}
	}

	seen := make(map[string]bool)
	var out []string
	for _, field := range rawFields {
		words := strings.FieldsFunc(strings.ToLower(field), func(r rune) bool {
			return !unicode.IsLetter(r) && !unicode.IsDigit(r)
		})
		for _, w := range words {
			if len(w) < 3 || identityStopwords[w] || w == brandLower {
				continue
			}
			// Normalize common UK/US jewellery spelling so giva.co matches both.
			if w == "jewellery" && !seen["jewelry"] {
				seen["jewelry"] = true
				out = append(out, "jewelry")
			} else if w == "jewelry" && !seen["jewellery"] {
				seen["jewellery"] = true
				out = append(out, "jewellery")
			}
			if !seen[w] {
				seen[w] = true
				out = append(out, w)
			}
		}
	}
	return out
}

func countIdentityOverlap(identityTokens []string, lowerText string) int {
	hits := 0
	for _, tok := range identityTokens {
		if strings.Contains(lowerText, tok) {
			hits++
		}
	}
	return hits
}

func hasDistinctOtherIndustry(lowerText string, identityTokens []string) bool {
	idSet := make(map[string]bool, len(identityTokens))
	for _, tok := range identityTokens {
		idSet[tok] = true
	}
	for _, marker := range distinctIndustryMarkers {
		if strings.Contains(lowerText, marker) && !idSet[marker] {
			return true
		}
	}
	return false
}

func detectListRank(prefix string) int {
	lastNL := strings.LastIndexByte(prefix, '\n')
	line := prefix
	if lastNL >= 0 {
		line = prefix[lastNL+1:]
	}
	trimmed := strings.TrimLeft(line, " \t*-")
	for rank := 1; rank <= 10; rank++ {
		dotPrefix := string(rune('0'+rank)) + "."
		parenPrefix := string(rune('0'+rank)) + ")"
		if rank == 10 {
			dotPrefix = "10."
			parenPrefix = "10)"
		}
		if strings.HasPrefix(trimmed, dotPrefix) || strings.HasPrefix(trimmed, parenPrefix) {
			return rank
		}
	}
	return 0
}

func slugifyBrand(name string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(name)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else if b.Len() > 0 {
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), "-")
}

// WilsonInterval95 computes the exact 95% Wilson score binomial confidence interval [low, high]
// for k successes out of n independent trials, clamped to [0, 1].
func WilsonInterval95(successes, total int) (low, high float64) {
	if total <= 0 {
		return 0, 0
	}
	if successes < 0 {
		successes = 0
	}
	if successes > total {
		successes = total
	}
	const z = 1.959963984540054 // 95% two-sided normal quantile
	z2 := z * z
	n := float64(total)
	p := float64(successes) / n

	denom := 1.0 + z2/n
	center := (p + z2/(2.0*n)) / denom
	halfWidth := (z * math.Sqrt((p*(1.0-p)+z2/(4.0*n))/n)) / denom

	low = roundProb(math.Max(0.0, center-halfWidth))
	high = roundProb(math.Min(1.0, center+halfWidth))
	return low, high
}

func roundProb(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*1000) / 1000
}
