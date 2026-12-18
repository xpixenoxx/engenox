// internal/probe/workers.go — Surface probe workers (live HTTP with web-search/grounding
// citation extraction when provider API keys are configured; candid local-fallback when offline).
//
// Cites: 11 §3 (per-surface probe), 06 §2.2 (Surface entity), ADR-0007 Thinning Rule.

package probe

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	entityv1 "github.com/engenox/contracts/generated/go/engenox/entity/v1"
	"google.golang.org/protobuf/types/known/timestamppb"
)

var sharedProbeHTTPClient = &http.Client{
	Timeout: 25 * time.Second,
	Transport: &http.Transport{
		MaxIdleConns:        32,
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     30 * time.Second,
	},
}

// HasLiveAPIKey reports whether the environment has a live provider API key configured
// for the target AI surface.
func HasLiveAPIKey(surface entityv1.Surface) bool {
	switch surface {
	case entityv1.Surface_SURFACE_CHATGPT:
		return strings.TrimSpace(os.Getenv("OPENAI_API_KEY")) != ""
	case entityv1.Surface_SURFACE_PERPLEXITY:
		return strings.TrimSpace(os.Getenv("PERPLEXITY_API_KEY")) != ""
	case entityv1.Surface_SURFACE_GEMINI:
		return strings.TrimSpace(os.Getenv("GOOGLE_API_KEY")) != ""
	case entityv1.Surface_SURFACE_GROK:
		return strings.TrimSpace(os.Getenv("XAI_API_KEY")) != ""
	case entityv1.Surface_SURFACE_CLAUDE:
		return strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")) != ""
	default:
		return false
	}
}

func probeHTTPClient(ctx context.Context, url string, headers map[string]string, payload any) ([]byte, error) {
	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}

	var lastErr error
	for attempt := 0; attempt < 2; attempt++ {
		req, rErr := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(bodyBytes))
		if rErr != nil {
			return nil, rErr
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}

		resp, doErr := sharedProbeHTTPClient.Do(req)
		if doErr != nil {
			lastErr = doErr
			if attempt == 0 && ctx.Err() == nil && sleepProbeContext(ctx, 400*time.Millisecond) == nil {
				continue
			}
			return nil, lastErr
		}

		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		if readErr != nil {
			lastErr = readErr
			if attempt == 0 && ctx.Err() == nil && sleepProbeContext(ctx, 400*time.Millisecond) == nil {
				continue
			}
			return nil, lastErr
		}

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			return respBytes, nil
		}

		httpErr := fmt.Errorf("provider HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBytes)))
		if attempt == 0 && (resp.StatusCode == http.StatusBadGateway || resp.StatusCode == http.StatusServiceUnavailable || resp.StatusCode == http.StatusGatewayTimeout) {
			lastErr = httpErr
			if sleepProbeContext(ctx, 400*time.Millisecond) == nil {
				continue
			}
		}
		return nil, httpErr
	}
	return nil, lastErr
}

func sleepProbeContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func probeOpenAICompat(ctx context.Context, endpoint, apiKey, model, query string) (string, []string, error) {
	raw, err := probeHTTPClient(
		ctx,
		endpoint,
		map[string]string{"Authorization": "Bearer " + apiKey},
		map[string]any{
			"model": model,
			"messages": []map[string]string{
				{"role": "user", "content": query},
			},
			"temperature": 0.2,
		},
	)
	if err != nil {
		return "", nil, err
	}
	var parsed struct {
		Citations []string `json:"citations"`
		Choices   []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", nil, err
	}
	if len(parsed.Choices) == 0 {
		return "", nil, fmt.Errorf("empty choices returned from %s", endpoint)
	}
	content := parsed.Choices[0].Message.Content
	return content, MergeUniqueURLs(parsed.Citations, ExtractURLs(content)), nil
}

func probeOpenAIWebSearch(ctx context.Context, apiKey, model, query string) (string, []string, error) {
	raw, err := probeHTTPClient(
		ctx,
		"https://api.openai.com/v1/responses",
		map[string]string{"Authorization": "Bearer " + apiKey},
		map[string]any{
			"model": model,
			"tools": []map[string]string{{"type": "web_search_preview"}},
			"input": query,
		},
	)
	if err != nil {
		return "", nil, err
	}
	var parsed struct {
		OutputText string `json:"output_text"`
		Output     []struct {
			Content []struct {
				Text        string `json:"text"`
				Annotations []struct {
					Type string `json:"type"`
					URL  string `json:"url"`
				} `json:"annotations"`
			} `json:"content"`
		} `json:"output"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", nil, err
	}

	var texts []string
	var urls []string
	if strings.TrimSpace(parsed.OutputText) != "" {
		texts = append(texts, strings.TrimSpace(parsed.OutputText))
	}
	for _, out := range parsed.Output {
		for _, c := range out.Content {
			if len(texts) == 0 && strings.TrimSpace(c.Text) != "" {
				texts = append(texts, strings.TrimSpace(c.Text))
			}
			for _, ann := range c.Annotations {
				if ann.URL != "" {
					urls = append(urls, ann.URL)
				}
			}
		}
	}
	answer := strings.Join(texts, "\n")
	if answer == "" {
		return "", nil, fmt.Errorf("empty OpenAI responses output")
	}
	return answer, MergeUniqueURLs(urls, ExtractURLs(answer)), nil
}

func buildFallbackAnswer(req ProbeRequest, surface entityv1.Surface, baseModel, label string) (*entityv1.AnswerEvent, error) {
	answer := fmt.Sprintf("[local-fallback] %s probe for '%s' (configure provider API key or save a Brand Card website URL for live web-grounded verification).", label, req.QueryTemplate)
	return buildGroundedAnswerEvent(req, surface, "local-fallback:"+baseModel, answer, nil), nil
}

// buildAnswerEvent constructs a Live API AnswerEvent, merging explicit citations with any inline answer URLs.
func buildAnswerEvent(
	req ProbeRequest,
	surface entityv1.Surface,
	modelID string,
	answer string,
	citedSources []string,
) *entityv1.AnswerEvent {
	return buildAnswerEventWithInlineOption(req, surface, modelID, answer, citedSources, true)
}

// buildGroundedAnswerEvent constructs a Web-Grounded or Fallback AnswerEvent using ONLY explicit
// citedSources so URLs inside diagnostic errors or echoed queries can never become false citations.
func buildGroundedAnswerEvent(
	req ProbeRequest,
	surface entityv1.Surface,
	modelID string,
	answer string,
	explicitCitations []string,
) *entityv1.AnswerEvent {
	return buildAnswerEventWithInlineOption(req, surface, modelID, answer, explicitCitations, false)
}

func buildAnswerEventWithInlineOption(
	req ProbeRequest,
	surface entityv1.Surface,
	modelID string,
	answer string,
	citedSources []string,
	extractInlineURLs bool,
) *entityv1.AnswerEvent {
	var mergedCitations []string
	if extractInlineURLs {
		mergedCitations = MergeUniqueURLs(citedSources, ExtractURLs(answer))
	} else {
		mergedCitations = MergeUniqueURLs(citedSources)
	}
	analysis := AnalyzeBrandStance(answer, BrandIdentityContext{
		Name:    req.BrandName,
		Website: req.BrandWebsite,
	}, surface)
	mentions := analysis.Mentions
	sampleIdx := req.SampleIdx
	if sampleIdx <= 0 {
		sampleIdx = 1
	}
	return &entityv1.AnswerEvent{
		Id:             fmt.Sprintf("%s-%s-answer-%d-%d", req.TenantID, surface.String(), sampleIdx, time.Now().UnixNano()),
		TenantId:       req.TenantID,
		ProbeId:        fmt.Sprintf("%s-probe-%s-%d", req.TenantID, surface.String(), sampleIdx),
		Surface:        surface,
		QueryText:      req.QueryTemplate,
		QueryId:        fmt.Sprintf("%s-query-%s", req.TenantID, surface.String()),
		ModelId:        modelID,
		SampleIdx:      int32(sampleIdx),
		VerbatimAnswer: answer,
		CitedSources:   mergedCitations,
		Mentions:       mentions,
		CapturedAt:     timestamppb.Now(),
	}
}

// ChatGPTWorker probes ChatGPT via OpenAI Responses (with web_search_preview) or Chat Completions.
type ChatGPTWorker struct {
	cfg ProbeConfig
}

func NewChatGPTWorker() *ChatGPTWorker {
	return &ChatGPTWorker{
		cfg: ProbeConfig{
			Timeout:         30 * time.Second,
			MaxRetries:      2,
			Cooldown:        5 * time.Minute,
			SamplesPerQuery: 3,
		},
	}
}

func (w *ChatGPTWorker) Surface() entityv1.Surface           { return entityv1.Surface_SURFACE_CHATGPT }
func (w *ChatGPTWorker) Config() ProbeConfig                 { return w.cfg }
func (w *ChatGPTWorker) HealthCheck(_ context.Context) error { return nil }

func (w *ChatGPTWorker) Probe(ctx context.Context, req ProbeRequest) (*entityv1.AnswerEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	model := os.Getenv("OPENAI_PROBE_MODEL")
	if model == "" {
		model = "gpt-4o-mini"
	}
	if apiKey := strings.TrimSpace(os.Getenv("OPENAI_API_KEY")); apiKey != "" {
		if answer, citations, err := probeOpenAIWebSearch(ctx, apiKey, model, req.QueryTemplate); err == nil {
			return buildAnswerEvent(req, entityv1.Surface_SURFACE_CHATGPT, model, answer, citations), nil
		}
		answer, citations, err := probeOpenAICompat(ctx, "https://api.openai.com/v1/chat/completions", apiKey, model, req.QueryTemplate)
		if err != nil {
			return nil, err
		}
		return buildAnswerEvent(req, entityv1.Surface_SURFACE_CHATGPT, model, answer, citations), nil
	}
	return buildFallbackAnswer(req, entityv1.Surface_SURFACE_CHATGPT, model, "ChatGPT")
}

// PerplexityWorker probes Perplexity Sonar and extracts its native citations[] array.
type PerplexityWorker struct {
	cfg ProbeConfig
}

func NewPerplexityWorker() *PerplexityWorker {
	return &PerplexityWorker{
		cfg: ProbeConfig{
			Timeout:         30 * time.Second,
			MaxRetries:      2,
			Cooldown:        5 * time.Minute,
			SamplesPerQuery: 3,
		},
	}
}

func (w *PerplexityWorker) Surface() entityv1.Surface           { return entityv1.Surface_SURFACE_PERPLEXITY }
func (w *PerplexityWorker) Config() ProbeConfig                 { return w.cfg }
func (w *PerplexityWorker) HealthCheck(_ context.Context) error { return nil }

func (w *PerplexityWorker) Probe(ctx context.Context, req ProbeRequest) (*entityv1.AnswerEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	model := "sonar"
	if apiKey := strings.TrimSpace(os.Getenv("PERPLEXITY_API_KEY")); apiKey != "" {
		answer, citations, err := probeOpenAICompat(ctx, "https://api.perplexity.ai/chat/completions", apiKey, model, req.QueryTemplate)
		if err != nil {
			return nil, err
		}
		return buildAnswerEvent(req, entityv1.Surface_SURFACE_PERPLEXITY, model, answer, citations), nil
	}
	return buildFallbackAnswer(req, entityv1.Surface_SURFACE_PERPLEXITY, model, "Perplexity")
}

// GeminiWorker probes Google Gemini with Google Search grounding (falling back cleanly to standard generateContent).
type GeminiWorker struct {
	cfg           ProbeConfig
	groundingMu   sync.Mutex
	groundingMode int // 0 = untested, 1 = supported, -1 = unsupported (e.g. free tier without search grounding)
}

func NewGeminiWorker() *GeminiWorker {
	return &GeminiWorker{
		cfg: ProbeConfig{
			Timeout:         30 * time.Second,
			MaxRetries:      2,
			Cooldown:        5 * time.Minute,
			SamplesPerQuery: 3,
		},
	}
}

func (w *GeminiWorker) Surface() entityv1.Surface           { return entityv1.Surface_SURFACE_GEMINI }
func (w *GeminiWorker) Config() ProbeConfig                 { return w.cfg }
func (w *GeminiWorker) HealthCheck(_ context.Context) error { return nil }

func isRateLimitRetryable429(errStr string) bool {
	if !strings.Contains(errStr, "provider HTTP 429") && !strings.Contains(errStr, "RESOURCE_EXHAUSTED") {
		return false
	}
	return strings.Contains(errStr, "retryDelay") ||
		strings.Contains(errStr, "GenerateRequestsPerMinute") ||
		strings.Contains(errStr, "PerDay")
}

func (w *GeminiWorker) Probe(ctx context.Context, req ProbeRequest) (*entityv1.AnswerEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	model := strings.TrimSpace(os.Getenv("GEMINI_PROBE_MODEL"))
	if model == "" {
		model = "gemini-3.8-flash"
	}
	if apiKey := strings.TrimSpace(os.Getenv("GOOGLE_API_KEY")); apiKey != "" {
		endpoint := fmt.Sprintf("https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent?key=%s", model, apiKey)
		plainPayload := map[string]any{
			"contents": []map[string]any{
				{"parts": []map[string]string{{"text": req.QueryTemplate}}},
			},
		}
		payloadWithGrounding := map[string]any{
			"contents": []map[string]any{
				{"parts": []map[string]string{{"text": req.QueryTemplate}}},
			},
			"tools": []map[string]any{
				{"google_search": map[string]any{}},
			},
		}

		var raw []byte
		var err error

		w.groundingMu.Lock()
		mode := w.groundingMode
		if strings.EqualFold(strings.TrimSpace(os.Getenv("GEMINI_DISABLE_GROUNDING")), "true") {
			mode = -1
			w.groundingMode = -1
		}
		if mode == 0 {
			// Single serialized probe discovers whether google_search grounding works on this key.
			raw, err = probeHTTPClient(ctx, endpoint, nil, payloadWithGrounding)
			if err == nil {
				w.groundingMode = 1
				w.groundingMu.Unlock()
			} else if isRateLimitRetryable429(err.Error()) {
				w.groundingMu.Unlock()
				return nil, err
			} else {
				w.groundingMode = -1
				w.groundingMu.Unlock()
				raw, err = probeHTTPClient(ctx, endpoint, nil, plainPayload)
				if err != nil {
					return nil, err
				}
			}
		} else {
			w.groundingMu.Unlock()
			if mode == 1 {
				raw, err = probeHTTPClient(ctx, endpoint, nil, payloadWithGrounding)
				if err != nil {
					if isRateLimitRetryable429(err.Error()) {
						return nil, err
					}
					w.groundingMu.Lock()
					w.groundingMode = -1
					w.groundingMu.Unlock()
					raw, err = probeHTTPClient(ctx, endpoint, nil, plainPayload)
					if err != nil {
						return nil, err
					}
				}
			} else {
				raw, err = probeHTTPClient(ctx, endpoint, nil, plainPayload)
				if err != nil {
					return nil, err
				}
			}
		}
		var parsed struct {
			Candidates []struct {
				Content struct {
					Parts []struct {
						Text string `json:"text"`
					} `json:"parts"`
				} `json:"content"`
				GroundingMetadata struct {
					GroundingChunks []struct {
						Web struct {
							URI string `json:"uri"`
						} `json:"web"`
					} `json:"groundingChunks"`
				} `json:"groundingMetadata"`
			} `json:"candidates"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, err
		}
		if len(parsed.Candidates) == 0 || len(parsed.Candidates[0].Content.Parts) == 0 {
			return nil, fmt.Errorf("empty Gemini candidate response")
		}
		var textParts []string
		for _, p := range parsed.Candidates[0].Content.Parts {
			if strings.TrimSpace(p.Text) != "" {
				textParts = append(textParts, p.Text)
			}
		}
		var citations []string
		for _, chunk := range parsed.Candidates[0].GroundingMetadata.GroundingChunks {
			if chunk.Web.URI != "" {
				citations = append(citations, chunk.Web.URI)
			}
		}
		return buildAnswerEvent(req, entityv1.Surface_SURFACE_GEMINI, model, strings.Join(textParts, "\n"), citations), nil
	}
	return buildFallbackAnswer(req, entityv1.Surface_SURFACE_GEMINI, model, "Gemini")
}

// GrokWorker probes xAI Grok when XAI_API_KEY is configured.
type GrokWorker struct {
	cfg ProbeConfig
}

func NewGrokWorker() *GrokWorker {
	return &GrokWorker{
		cfg: ProbeConfig{
			Timeout:         30 * time.Second,
			MaxRetries:      2,
			Cooldown:        5 * time.Minute,
			SamplesPerQuery: 3,
		},
	}
}

func (w *GrokWorker) Surface() entityv1.Surface           { return entityv1.Surface_SURFACE_GROK }
func (w *GrokWorker) Config() ProbeConfig                 { return w.cfg }
func (w *GrokWorker) HealthCheck(_ context.Context) error { return nil }

func (w *GrokWorker) Probe(ctx context.Context, req ProbeRequest) (*entityv1.AnswerEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	model := "grok-2-latest"
	if apiKey := strings.TrimSpace(os.Getenv("XAI_API_KEY")); apiKey != "" {
		answer, citations, err := probeOpenAICompat(ctx, "https://api.x.ai/v1/chat/completions", apiKey, model, req.QueryTemplate)
		if err != nil {
			return nil, err
		}
		return buildAnswerEvent(req, entityv1.Surface_SURFACE_GROK, model, answer, citations), nil
	}
	return buildFallbackAnswer(req, entityv1.Surface_SURFACE_GROK, model, "Grok")
}

// ClaudeWorker probes Anthropic Claude when ANTHROPIC_API_KEY is configured.
type ClaudeWorker struct {
	cfg ProbeConfig
}

func NewClaudeWorker() *ClaudeWorker {
	return &ClaudeWorker{
		cfg: ProbeConfig{
			Timeout:         30 * time.Second,
			MaxRetries:      2,
			Cooldown:        5 * time.Minute,
			SamplesPerQuery: 3,
		},
	}
}

func (w *ClaudeWorker) Surface() entityv1.Surface           { return entityv1.Surface_SURFACE_CLAUDE }
func (w *ClaudeWorker) Config() ProbeConfig                 { return w.cfg }
func (w *ClaudeWorker) HealthCheck(_ context.Context) error { return nil }

func (w *ClaudeWorker) Probe(ctx context.Context, req ProbeRequest) (*entityv1.AnswerEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	model := "claude-haiku-4-5"
	if apiKey := strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")); apiKey != "" {
		raw, err := probeHTTPClient(
			ctx,
			"https://api.anthropic.com/v1/messages",
			map[string]string{
				"x-api-key":         apiKey,
				"anthropic-version": "2023-06-01",
			},
			map[string]any{
				"model":      model,
				"max_tokens": 512,
				"messages":   []map[string]string{{"role": "user", "content": req.QueryTemplate}},
			},
		)
		if err != nil {
			return nil, err
		}
		var parsed struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil {
			return nil, err
		}
		if len(parsed.Content) == 0 {
			return nil, fmt.Errorf("empty Anthropic content response")
		}
		answer := parsed.Content[0].Text
		return buildAnswerEvent(req, entityv1.Surface_SURFACE_CLAUDE, model, answer, ExtractURLs(answer)), nil
	}
	return buildFallbackAnswer(req, entityv1.Surface_SURFACE_CLAUDE, model, "Claude")
}

// AllWorkers returns the complete set of surface workers.
func AllWorkers() []SurfaceWorker {
	return []SurfaceWorker{
		NewChatGPTWorker(),
		NewPerplexityWorker(),
		NewGeminiWorker(),
		NewGrokWorker(),
		NewClaudeWorker(),
	}
}
