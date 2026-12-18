// client/measurementClient.ts — REST client for MeasurementService (M4-thin).
//
// The temporal activities call the measurement service via REST over HTTP/1.1.
// The measurement URL is configured via MEASUREMENT_URL env var (default: http://localhost:8083).
//
// In M4-thin, the measurement service only exposes a REST API (FastAPI).
// M4-thicken will add ConnectRPC gRPC service.
// The client uses the generated protobuf types for request/response shapes.
//
// Cites: 11 §2 (gateway is the single model-touching surface), 24 §3 (services only call
// via generated clients), 13 §4 (CIO corpus spine), ADR-0007 (thin-column-then-thicken).

import { create } from "@bufbuild/protobuf";
import type {
  ConformalCoverage,
  GetOutcomeRequest,
  GetOutcomeResponse,
  ListOutcomesRequest,
  ListOutcomesResponse,
  OutcomeSummary,
  RecordMeasurementRequest,
  RecordMeasurementResponse,
  StartMeasurementRequest,
  StartMeasurementResponse,
} from "@engenox/contracts/service/v1/measurement";
import type { Outcome } from "@engenox/contracts/entity/v1/intervention";
import {
  ConformalCoverageSchema,
  GetOutcomeRequestSchema,
  ListOutcomesRequestSchema,
  RecordMeasurementRequestSchema,
  StartMeasurementRequestSchema,
} from "@engenox/contracts/service/v1/measurement";
import { OutcomeSchema } from "@engenox/contracts/entity/v1/intervention";

// Response type interfaces for REST API (M4-thin)

interface StartMeasurementResponseData {
  outcome_id?: string;
  outcomeId?: string;
  treatment_time?: string;
  treatmentTime?: { seconds: string | number; nanos: string | number } | string;
}

interface RecordMeasurementResponseData {
  recorded: boolean;
  foreign_change_detected?: boolean;
  foreignChangeDetected?: boolean;
  foreign_change_reason?: string;
  foreignChangeReason?: string;
}

interface GetOutcomeResponseData {
  outcome?: Outcome;
  coverage?: ConformalCoverage;
}

interface ListOutcomesResponseData {
  outcomes: OutcomeSummary[];
  next_page_token?: string;
  nextPageToken?: string;
}

const MEASUREMENT_URL = process.env.MEASUREMENT_URL ?? "http://localhost:8083";

function buildMeasurementHeaders(tenantId: string, idempotencyKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Tenant-ID": tenantId,
  };
  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  return headers;
}

function parseTreatmentTime(raw: StartMeasurementResponseData["treatmentTime"] | string | undefined): Date {
  if (typeof raw === "string" && raw.length > 0) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (raw && typeof raw === "object") {
    return new Date(
      Number(raw.seconds ?? 0) * 1000 +
        Math.floor(Number(raw.nanos ?? 0) / 1_000_000)
    );
  }
  return new Date();
}

// ============================================================================
// StartMeasurement — starts a measurement window for an intervention (M4-thin)
// Maps to POST /v1/measurements/start
// ============================================================================

export interface StartMeasurementInput {
  tenantId: string;
  interventionId: string;
  mergeCommitSha: string;
  idempotencyKey: string;
}

export interface StartMeasurementOutput {
  outcomeId: string;
  treatmentTime: Date;
}

export async function callStartMeasurement(
  input: StartMeasurementInput
): Promise<StartMeasurementOutput> {
  create(StartMeasurementRequestSchema, {
    tenantId: input.tenantId,
    interventionId: input.interventionId,
    mergeCommitSha: input.mergeCommitSha,
    idempotencyKey: input.idempotencyKey,
  });

  try {
    const response = await fetch(`${MEASUREMENT_URL}/v1/measurements/start`, {
      method: "POST",
      headers: buildMeasurementHeaders(input.tenantId, input.idempotencyKey),
      body: JSON.stringify({
        intervention_id: input.interventionId,
        merge_commit_sha: input.mergeCommitSha,
        idempotency_key: input.idempotencyKey,
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json() as StartMeasurementResponseData;
    const treatmentTime = parseTreatmentTime(data.treatment_time ?? data.treatmentTime);

    return {
      outcomeId: data.outcome_id ?? data.outcomeId ?? "",
      treatmentTime,
    };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(
        `[${input.idempotencyKey}] Measurement service unavailable, using fallback:`,
        error
      );
      return {
        outcomeId: `${input.tenantId}-${input.interventionId}-outcome-${input.idempotencyKey}`,
        treatmentTime: new Date(),
      };
    }
    throw error;
  }
}

// ============================================================================
// RecordMeasurement — records a measurement point for an outcome (M4-thin)
// Maps to POST /v1/measurements/record
// ============================================================================

export interface RecordMeasurementInput {
  tenantId?: string;
  outcomeId: string;
  surfaceId: string;
  value: number;
  idempotencyKey: string;
}

export interface RecordMeasurementOutput {
  recorded: boolean;
  foreignChangeDetected: boolean;
  foreignChangeReason: string;
}

export async function callRecordMeasurement(
  input: RecordMeasurementInput
): Promise<RecordMeasurementOutput> {
  create(RecordMeasurementRequestSchema, {
    outcomeId: input.outcomeId,
    surfaceId: input.surfaceId,
    value: input.value,
    idempotencyKey: input.idempotencyKey,
  });

  try {
    const response = await fetch(`${MEASUREMENT_URL}/v1/measurements/record`, {
      method: "POST",
      headers: buildMeasurementHeaders(input.tenantId ?? "", input.idempotencyKey),
      body: JSON.stringify({
        outcome_id: input.outcomeId,
        surface_id: input.surfaceId,
        value: input.value,
        idempotency_key: input.idempotencyKey,
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json() as RecordMeasurementResponseData;
    return {
      recorded: data.recorded,
      foreignChangeDetected: data.foreign_change_detected ?? data.foreignChangeDetected ?? false,
      foreignChangeReason: data.foreign_change_reason ?? data.foreignChangeReason ?? "",
    };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(
        `[${input.idempotencyKey}] Measurement service unavailable, using fallback:`,
        error
      );
      return {
        recorded: true,
        foreignChangeDetected: false,
        foreignChangeReason: "measurement service unavailable (fallback)",
      };
    }
    throw error;
  }
}

// ============================================================================
// GetOutcome — gets the full outcome with lift + CI + conformal + foreign-change (M4-thin)
// Maps to GET /v1/measurements/outcome/{outcomeId}
// ============================================================================

export interface GetOutcomeInput {
  tenantId?: string;
  outcomeId: string;
}

export interface GetOutcomeOutput {
  outcome: Outcome | undefined;
  coverage: ConformalCoverage | undefined;
}

export async function callGetOutcome(
  input: GetOutcomeInput
): Promise<GetOutcomeOutput> {
  create(GetOutcomeRequestSchema, {
    outcomeId: input.outcomeId,
  });

  try {
    const response = await fetch(
      `${MEASUREMENT_URL}/v1/measurements/outcome/${encodeURIComponent(input.outcomeId)}`,
      {
        method: "GET",
        headers: buildMeasurementHeaders(input.tenantId ?? ""),
      }
    );

    if (!response.ok) {
      if (response.status === 404) {
        return { outcome: undefined, coverage: undefined };
      }
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json() as GetOutcomeResponseData;
    return {
      outcome: data.outcome
        ? create(OutcomeSchema, data.outcome)
        : undefined,
      coverage: data.coverage
        ? create(ConformalCoverageSchema, data.coverage)
        : undefined,
    };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(
        `[${input.outcomeId}] Measurement service unavailable, using fallback:`,
        error
      );
      return {
        outcome: undefined,
        coverage: undefined,
      };
    }
    throw error;
  }
}

// ============================================================================
// ListOutcomes — lists outcomes for a tenant (M4-thin)
// Maps to GET /v1/measurements/outcomes?tenant_id={tenantId}
// ============================================================================

export interface ListOutcomesInput {
  tenantId: string;
  pageSize?: number;
  pageToken?: string;
}

export interface ListOutcomesOutput {
  outcomes: OutcomeSummary[];
  nextPageToken: string;
}

export async function callListOutcomes(
  input: ListOutcomesInput
): Promise<ListOutcomesOutput> {
  const request = create(ListOutcomesRequestSchema, {
    tenantId: input.tenantId,
    pageSize: input.pageSize ?? 50,
    pageToken: input.pageToken ?? "",
  });

  try {
    const params = new URLSearchParams();
    params.set("tenant_id", request.tenantId);
    if (request.pageSize) params.set("page_size", String(request.pageSize));
    if (request.pageToken) params.set("page_token", request.pageToken);

    const response = await fetch(
      `${MEASUREMENT_URL}/v1/measurements/outcomes?${params.toString()}`,
      {
        method: "GET",
        headers: buildMeasurementHeaders(input.tenantId),
      }
    );

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json() as ListOutcomesResponseData;
    return {
      outcomes: data.outcomes,
      nextPageToken: data.next_page_token ?? data.nextPageToken ?? "",
    };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(
        `[${input.tenantId}] Measurement service unavailable, using fallback:`,
        error
      );
      return {
        outcomes: [],
        nextPageToken: "",
      };
    }
    throw error;
  }
}

// ============================================================================
// RunMeasurementPipeline — runs full M4-thin pipeline (SCM/DML/Conformal/FC/Quarantine/Corpus)
// Maps to POST /v1/measurements/pipeline
// ============================================================================

export interface RunMeasurementPipelineInput {
  tenantId: string;
  interventionId: string;
  idempotencyKey: string;
  // Pre-treatment outcome data
  treatedPreSeries: Array<{ timestamp: string; value: number }>;
  controlPrePanel: Record<string, Array<{ timestamp: string; value: number }>>;
  // Post-treatment outcome data
  treatedPostSeries: Array<{ timestamp: string; value: number }>;
  controlPostPanel: Record<string, Array<{ timestamp: string; value: number }>>;
  treatmentStartIndex: number;
  // DML covariates (post-treatment)
  dmlOutcome: number[];
  dmlTreatment: number[];
  dmlCovariates: number[][];
  // Foreign change series (e.g., daily impressions)
  foreignChangeSeries?: Array<{ timestamp: string; value: number }>;
  predictedCiLow?: number;
  autoRegretRollback?: boolean;
}

export interface RunMeasurementPipelineOutput {
  outcomeId: string;
  scmResult?: {
    status: string;
    ate: number | null;
    ate_ci_lower: number | null;
    ate_ci_upper: number | null;
    weights: Record<string, number> | null;
    pre_fit_rmse: number | null;
    pre_fit_max_abs_error: number | null;
    reason: string | null;
    integrity_tags: Record<string, unknown>;
  } | null;
  dmlResult?: {
    status: string;
    lift: number | null;
    lift_se: number | null;
    lift_ci_lower: number | null;
    lift_ci_upper: number | null;
    reason: string | null;
    integrity_tags: Record<string, unknown>;
  } | null;
  conformalCoverage?: Record<string, unknown> | null;
  foreignChangeResult?: Record<string, unknown> | null;
  quarantineDecision?: {
    status: string;
    allowed: boolean;
    reason: string;
    integrity_tags: Record<string, unknown>;
  } | null;
  corpusWritten: boolean;
  corpusRowId: number | null;
  regretDetected: boolean;
  regretReason?: string;
  regretRollback?: Record<string, unknown> | null;
  error?: string;
}

export async function callRunMeasurementPipeline(
  input: RunMeasurementPipelineInput
): Promise<RunMeasurementPipelineOutput> {
  try {
    const response = await fetch(`${MEASUREMENT_URL}/v1/measurements/pipeline`, {
      method: "POST",
      headers: buildMeasurementHeaders(input.tenantId, input.idempotencyKey),
      body: JSON.stringify({
        intervention_id: input.interventionId,
        treated_pre_series: input.treatedPreSeries,
        control_pre_panel: input.controlPrePanel,
        treated_post_series: input.treatedPostSeries,
        control_post_panel: input.controlPostPanel,
        treatment_start_index: input.treatmentStartIndex,
        dml_outcome: input.dmlOutcome,
        dml_treatment: input.dmlTreatment,
        dml_covariates: input.dmlCovariates,
        foreign_change_series: input.foreignChangeSeries,
        ...(typeof input.predictedCiLow === "number" ? { predicted_ci_low: input.predictedCiLow } : {}),
        ...(typeof input.autoRegretRollback === "boolean"
          ? { auto_regret_rollback: input.autoRegretRollback }
          : {}),
        idempotency_key: input.idempotencyKey,
      }),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const data = await response.json() as Record<string, unknown>;
    const regretReasonRaw = data.regret_reason ?? data.regretReason;
    return {
      outcomeId: String(data.outcome_id ?? data.outcomeId ?? ""),
      scmResult: (data.scm_result ?? data.scmResult ?? null) as NonNullable<RunMeasurementPipelineOutput["scmResult"]> | null,
      dmlResult: (data.dml_result ?? data.dmlResult ?? null) as NonNullable<RunMeasurementPipelineOutput["dmlResult"]> | null,
      conformalCoverage: (data.conformal_coverage ?? data.conformalCoverage ?? null) as NonNullable<RunMeasurementPipelineOutput["conformalCoverage"]> | null,
      foreignChangeResult: (data.foreign_change_result ?? data.foreignChangeResult ?? null) as NonNullable<RunMeasurementPipelineOutput["foreignChangeResult"]> | null,
      quarantineDecision: (data.quarantine_decision ?? data.quarantineDecision ?? null) as NonNullable<RunMeasurementPipelineOutput["quarantineDecision"]> | null,
      corpusWritten: Boolean(data.corpus_written ?? data.corpusWritten ?? false),
      corpusRowId: (data.corpus_row_id ?? data.corpusRowId ?? null) as RunMeasurementPipelineOutput["corpusRowId"],
      regretDetected: Boolean(data.regret_detected ?? data.regretDetected ?? false),
      ...(typeof regretReasonRaw === "string" && regretReasonRaw ? { regretReason: regretReasonRaw } : {}),
      regretRollback: (data.regret_rollback ?? data.regretRollback ?? null) as NonNullable<RunMeasurementPipelineOutput["regretRollback"]> | null,
      ...(typeof data.error === "string" ? { error: data.error } : {}),
    };
  } catch (error) {
    if (process.env.TEMPORAL_ALLOW_FALLBACK === "true") {
      console.warn(
        `[${input.idempotencyKey}] Measurement pipeline unavailable, returning fallback:`,
        error
      );
      return {
        outcomeId: `${input.tenantId}-${input.interventionId}-outcome-${input.idempotencyKey}`,
        scmResult: null,
        dmlResult: null,
        conformalCoverage: null,
        foreignChangeResult: null,
        quarantineDecision: null,
        corpusWritten: false,
        corpusRowId: null,
        regretDetected: false,
        regretRollback: null,
        error: "measurement pipeline unavailable (fallback)",
      };
    }
    throw error;
  }
}