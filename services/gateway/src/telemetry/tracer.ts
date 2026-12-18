// telemetry/tracer.ts — Lightweight OTLP/HTTP JSON & Langfuse span emitter (11 §2e, §7).
//
// Zero external dependencies: exports every gateway seam span (traceId, spanId,
// parentSpanId, seam, modelId, provider, grounded, costTokens, latencyMs) to:
//   - Langfuse (/api/public/ingestion) when LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY are set
//   - OTel Collector (/v1/traces JSON) when OTEL_EXPORTER_OTLP_ENDPOINT is set
//   - Bounded per-process ring buffer exposed via authenticated GET /v1/traces.

import { randomBytes } from "node:crypto";

export interface GatewaySeamTraceRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  tenantId: string;
  seam: string;
  modelId: string;
  provider: string;
  family: number;
  promptVersion: string;
  status: "OK" | "FALLBACK" | "REJECTED";
  grounded: boolean;
  costTokens: number;
  latencyMs: number;
  constraintApplied: boolean;
  startedAt: string;
  endedAt: string;
  inputSummary?: string;
  outputSummary?: string;
  error?: string;
}

export interface TracerConfig {
  langfuseHost?: string;
  langfusePublicKey?: string;
  langfuseSecretKey?: string;
  otlpEndpoint?: string;
  maxBufferedSpans?: number;
  fetchImpl?: typeof fetch;
}

export interface TracerStatus {
  langfuseEnabled: boolean;
  otlpEnabled: boolean;
  bufferedSpans: number;
}

export function parseTraceparent(header?: string): { traceId?: string; parentSpanId?: string } {
  if (!header) return {};
  const parts = header.trim().split("-");
  if (parts.length !== 4) return {};
  const traceId = parts[1];
  const parentSpanId = parts[2];
  if (!traceId || !/^[0-9a-f]{32}$/i.test(traceId)) return {};
  if (!parentSpanId || !/^[0-9a-f]{16}$/i.test(parentSpanId)) {
    return { traceId };
  }
  return { traceId, parentSpanId };
}

function normalizeHexId(raw: string, hexLength: number): string {
  const cleaned = raw.replace(/[^0-9a-f]/gi, "").toLowerCase();
  if (cleaned.length >= hexLength) {
    return cleaned.slice(0, hexLength);
  }
  if (cleaned.length > 0) {
    return cleaned.padEnd(hexLength, "0");
  }
  return randomBytes(hexLength / 2).toString("hex");
}

function toUnixNanoString(isoTimestamp: string): string {
  const ms = Date.parse(isoTimestamp);
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return (BigInt(safeMs) * 1_000_000n).toString();
}

export function buildLangfusePayload(span: GatewaySeamTraceRecord): {
  batch: Array<Record<string, unknown>>;
} {
  return {
    batch: [
      {
        id: `lf-trace-${span.spanId}`,
        type: "trace-create",
        timestamp: span.endedAt,
        body: {
          id: span.traceId,
          name: `gateway.${span.seam}`,
          userId: span.tenantId,
          metadata: {
            tenantId: span.tenantId,
            seam: span.seam,
            provider: span.provider,
            grounded: span.grounded,
            status: span.status,
          },
          tags: ["engenox", "gateway", span.seam, span.status.toLowerCase()],
        },
      },
      {
        id: `lf-gen-${span.spanId}`,
        type: "generation-create",
        timestamp: span.endedAt,
        body: {
          id: span.spanId,
          traceId: span.traceId,
          parentObservationId: span.parentSpanId ?? null,
          name: `seam:${span.seam}`,
          startTime: span.startedAt,
          endTime: span.endedAt,
          model: span.modelId,
          input: span.inputSummary ?? null,
          output: span.outputSummary ?? null,
          usage: {
            total: span.costTokens,
          },
          level: span.status === "OK" ? "DEFAULT" : "WARNING",
          statusMessage: span.error ?? `${span.status} (grounded=${span.grounded})`,
          metadata: {
            tenantId: span.tenantId,
            family: span.family,
            promptVersion: span.promptVersion,
            constraintApplied: span.constraintApplied,
            latencyMs: span.latencyMs,
            grounded: span.grounded,
          },
        },
      },
    ],
  };
}

export function buildOtlpPayload(span: GatewaySeamTraceRecord): Record<string, unknown> {
  const otelTraceId = normalizeHexId(span.traceId, 32);
  const otelSpanId = normalizeHexId(span.spanId, 16);
  const otelParentSpanId = span.parentSpanId ? normalizeHexId(span.parentSpanId, 16) : undefined;

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "engenox-gateway" } },
            { key: "service.version", value: { stringValue: "0.1.0" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "engenox.gateway.seams", version: "1.0.0" },
            spans: [
              {
                traceId: otelTraceId,
                spanId: otelSpanId,
                ...(otelParentSpanId ? { parentSpanId: otelParentSpanId } : {}),
                name: `gateway.${span.seam}`,
                kind: 3, // SPAN_KIND_CLIENT
                startTimeUnixNano: toUnixNanoString(span.startedAt),
                endTimeUnixNano: toUnixNanoString(span.endedAt),
                attributes: [
                  { key: "engenox.tenant_id", value: { stringValue: span.tenantId } },
                  { key: "engenox.seam", value: { stringValue: span.seam } },
                  { key: "engenox.seam.status", value: { stringValue: span.status } },
                  { key: "engenox.seam.grounded", value: { boolValue: span.grounded } },
                  { key: "engenox.seam.constraint_applied", value: { boolValue: span.constraintApplied } },
                  { key: "gen_ai.system", value: { stringValue: span.provider } },
                  { key: "gen_ai.request.model", value: { stringValue: span.modelId } },
                  { key: "gen_ai.usage.total_tokens", value: { intValue: span.costTokens } },
                  { key: "engenox.latency_ms", value: { intValue: span.latencyMs } },
                ],
                status: {
                  code: span.status === "REJECTED" || span.error ? 2 : 1,
                  ...(span.error ? { message: span.error } : {}),
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

export class GatewayTracer {
  private readonly langfuseHost: string;
  private readonly langfusePublicKey: string;
  private readonly langfuseSecretKey: string;
  private readonly otlpEndpoint: string;
  private readonly maxBufferedSpans: number;
  private readonly fetchFn: typeof fetch;
  private readonly spans: GatewaySeamTraceRecord[] = [];

  constructor(config: TracerConfig = {}) {
    this.langfuseHost = (config.langfuseHost ?? "http://localhost:3001").replace(/\/$/, "");
    this.langfusePublicKey = (config.langfusePublicKey ?? "").trim();
    this.langfuseSecretKey = (config.langfuseSecretKey ?? "").trim();
    const rawOtlp = (config.otlpEndpoint ?? "").trim().replace(/\/$/, "");
    this.otlpEndpoint = rawOtlp
      ? rawOtlp.endsWith("/v1/traces")
        ? rawOtlp
        : `${rawOtlp}/v1/traces`
      : "";
    this.maxBufferedSpans = Math.max(10, config.maxBufferedSpans ?? 200);
    this.fetchFn = config.fetchImpl ?? globalThis.fetch;
  }

  static fromEnv(envVars: Record<string, string | undefined> = process.env): GatewayTracer {
    return new GatewayTracer({
      langfuseHost: envVars.LANGFUSE_HOST?.trim() || envVars.LANGFUSE_BASE_URL?.trim() || "http://localhost:3001",
      langfusePublicKey: envVars.LANGFUSE_PUBLIC_KEY ?? "",
      langfuseSecretKey: envVars.LANGFUSE_SECRET_KEY ?? "",
      otlpEndpoint: envVars.OTEL_EXPORTER_OTLP_ENDPOINT ?? "",
    });
  }

  getStatus(): TracerStatus {
    return {
      langfuseEnabled: Boolean(this.langfusePublicKey && this.langfuseSecretKey),
      otlpEnabled: Boolean(this.otlpEndpoint),
      bufferedSpans: this.spans.length,
    };
  }

  record(span: GatewaySeamTraceRecord): void {
    const normalized: GatewaySeamTraceRecord = {
      ...span,
      spanId: span.spanId || randomBytes(8).toString("hex"),
      traceId: span.traceId || randomBytes(16).toString("hex"),
    };

    this.spans.push(normalized);
    if (this.spans.length > this.maxBufferedSpans) {
      this.spans.splice(0, this.spans.length - this.maxBufferedSpans);
    }

    if (this.langfusePublicKey && this.langfuseSecretKey && typeof this.fetchFn === "function") {
      const authToken = Buffer.from(`${this.langfusePublicKey}:${this.langfuseSecretKey}`).toString("base64");
      void Promise.resolve(
        this.fetchFn(`${this.langfuseHost}/api/public/ingestion`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Basic ${authToken}`,
          },
          body: JSON.stringify(buildLangfusePayload(normalized)),
          signal: AbortSignal.timeout(3000),
        }),
      ).catch(() => undefined);
    }

    if (this.otlpEndpoint && typeof this.fetchFn === "function") {
      void Promise.resolve(
        this.fetchFn(this.otlpEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildOtlpPayload(normalized)),
          signal: AbortSignal.timeout(3000),
        }),
      ).catch(() => undefined);
    }
  }

  listForTenant(tenantId: string, limit = 50): GatewaySeamTraceRecord[] {
    const cap = Math.max(1, Math.min(limit, this.maxBufferedSpans));
    const out: GatewaySeamTraceRecord[] = [];
    for (let i = this.spans.length - 1; i >= 0 && out.length < cap; i--) {
      const item = this.spans[i];
      if (item && item.tenantId === tenantId) {
        out.push(item);
      }
    }
    return out;
  }
}
