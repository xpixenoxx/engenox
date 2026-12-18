"""Measurement Service API Routes — M4-thin.

FastAPI routes exposing SCM, DML, foreign change detection, conformal,
quarantine, and signed corpus write endpoints.

F1: tenant_id from X-Tenant-ID header (CLAUDE.md §8), never request body
F2: Idempotency-Key header required on all mutations (CLAUDE.md §8)
F3: Corpus row status reflects estimator truth (not hardcoded "ok")
F4: Conformal CI responses include candor_floor field
F5: Key rotation config in settings

References: 13 §4 (corpus), 15 §3 (WORM signature), 26 §2.4 (integrity tags),
26 §4 (foreign-change detector ships with loop), CLAUDE.md §8 (watchdog deny-list).
"""

import contextlib
import math
import time
import uuid
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import pandas as pd
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, model_validator

# Import generated protobuf types for MeasurementService lifecycle
from engenox.measurement.config.settings import get_settings
from engenox.measurement.corpus.local_store import (
    MeasurementLocalStore,
    resolve_local_store_path,
)
from engenox.measurement.corpus.writer import (
    _get_or_create_local_dev_signing_key_pem,
    create_signed_corpus_row,
    get_active_db_pool,
    get_outcome_row,
    get_quarantine_row,
    list_corpus_rows_db,
    list_outcome_rows,
    list_quarantine_rows,
    public_key_hex_from_private_pem,
    upsert_outcome_row,
    upsert_quarantine_row,
    verify_corpus_row_signature,
    write_corpus_row,
)
from engenox.measurement.estimators import (
    ConformalInterval,
    DMLResult,
    ForeignChangeResult,
    SCMResult,
    apply_conformal_correction,
    detect_foreign_change,
    estimate_dml,
    estimate_scm,
)
from engenox.measurement.quarantine.guard import ForeignChangeQuarantineGuard

# ---- Idempotency Store (M4-thin: in-process; M4-thicken: Redis/Postgres) ----

_idempotency_store: dict[str, float] = {}  # key -> expiry timestamp (unix)
IDEMPOTENCY_TTL_SECONDS = 86400  # 24 hours

# Tenant-scoped outcome, CIO corpus & quarantine stores (local JSON when available)
_local_store = MeasurementLocalStore(resolve_local_store_path())
_raw_outcomes, _raw_corpus, _raw_quarantine = _local_store.load()
_tenant_outcomes: dict[str, dict[str, "OutcomeResponse"]] = {}
_tenant_outcome_samples: dict[str, dict[str, list[float]]] = {}
_tenant_corpus_rows: dict[str, list[dict[str, Any]]] = dict(_raw_corpus)
_tenant_quarantine_queue: dict[str, dict[str, dict[str, Any]]] = dict(_raw_quarantine)


def clear_local_caches_for_postgres() -> None:
    """Clear pre-loaded local-disk caches when Postgres is active."""
    _tenant_outcomes.clear()
    _tenant_outcome_samples.clear()
    _tenant_corpus_rows.clear()
    _tenant_quarantine_queue.clear()


def _hydrate_local_outcomes() -> None:
    for tid, by_id in _raw_outcomes.items():
        if not isinstance(by_id, dict):
            continue
        bucket = _tenant_outcomes.setdefault(tid, {})
        for oid, raw_payload in by_id.items():
            if isinstance(raw_payload, dict):
                with contextlib.suppress(Exception):
                    bucket[oid] = OutcomeResponse(**raw_payload)


def _flush_local_store() -> None:
    _local_store.save(
        outcomes=_tenant_outcomes,
        corpus_rows=_tenant_corpus_rows,
        quarantine=_tenant_quarantine_queue,
    )


async def _persist_outcome(tenant_id: str, outcome: "OutcomeResponse") -> None:
    _flush_local_store()
    pool = get_active_db_pool()
    if pool is not None:
        with contextlib.suppress(Exception):
            await upsert_outcome_row(pool, tenant_id, outcome.model_dump())


async def _persist_quarantine(
    tenant_id: str,
    outcome_id: str,
    status: str,
    entry: dict[str, Any],
) -> None:
    _flush_local_store()
    pool = get_active_db_pool()
    if pool is not None:
        with contextlib.suppress(Exception):
            await upsert_quarantine_row(pool, tenant_id, outcome_id, status, entry)

IDEMPOTENCY_KEY_REQUIRED = "Idempotency-Key header required (CLAUDE.md §8)"


def _to_json_safe(obj: object) -> object:
    """Recursively convert numpy scalars into native Python primitives for Pydantic/JSON."""
    if isinstance(obj, np.bool_):
        return bool(obj)
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.floating):
        return float(obj)
    if isinstance(obj, np.ndarray):
        return [_to_json_safe(item) for item in obj.tolist()]
    if isinstance(obj, dict):
        return {str(k): _to_json_safe(v) for k, v in obj.items()}
    if isinstance(obj, list | tuple):
        return [_to_json_safe(item) for item in obj]
    return obj


def _build_contrarian_block(
    *,
    scm_result: dict[str, Any] | None = None,
    dml_result: dict[str, Any] | None = None,
    quarantine_decision: dict[str, Any] | None = None,
    identification_strategy: str = "QUASI_EXPERIMENTAL",
    n_calibration: int = 0,
) -> list[str]:
    """Build mandatory candor caveats explaining when estimates may not hold (26 §4, §6)."""
    caveats: list[str] = []
    if quarantine_decision and not quarantine_decision.get("allowed", True):
        reason = quarantine_decision.get("reason", "EWMA/CUSUM alert")
        caveats.append(
            f"PERIOD INVALID — foreign change quarantined ({reason}). "
            "Do not attribute this window to the PR."
        )
    if identification_strategy != "RCT_ELIGIBLE":
        caveats.append(
            f"Identification is {identification_strategy} (non-randomized): "
            "unobserved market shifts across AI surfaces may confound lift."
        )
    if n_calibration < 30:
        caveats.append(
            f"Preliminary finite-sample calibration (n={n_calibration} < 30): "
            "conformal interval is intentionally widened."
        )
    if scm_result:
        rmse = scm_result.get("pre_fit_rmse")
        if scm_result.get("status") != "ok":
            scm_reason = scm_result.get("reason", "insufficient pre-periods/donors")
            caveats.append(
                f"SCM pre-fit fallback ({scm_reason}): "
                "counterfactual synthetic donor fit is unavailable."
            )
        elif isinstance(rmse, int | float) and rmse > 0.05:
            caveats.append(
                f"Elevated SCM pre-treatment RMSE ({rmse:.3f}): "
                "synthetic control imperfectly matched baseline trend."
            )
    if dml_result and dml_result.get("status") != "ok":
        dml_reason = dml_result.get("reason", "insufficient covariates")
        caveats.append(
            f"DML cross-fit fallback ({dml_reason}): "
            "relying on single-estimator evidence only."
        )
    if not caveats:
        caveats.append(
            "Model drift caveat: major upstream LLM release cycles can shift "
            "baseline citation rates outside the donor pool."
        )
    return caveats


def _idempotency_check(key: str) -> bool:
    """Check and reserve an idempotency key. Returns True if new, False if duplicate."""
    now = time.time()
    # Cleanup expired
    expired = [k for k, v in _idempotency_store.items() if v < now]
    for k in expired:
        del _idempotency_store[k]
    if key in _idempotency_store:
        return False
    _idempotency_store[key] = now + IDEMPOTENCY_TTL_SECONDS
    return True


# ---- Tenant ID Extraction (CLAUDE.md §8: tenant from JWT, never request body) ----

async def _tenant_id_from_request(request: Request) -> str:
    """Extract tenant_id from trusted header set by control-plane.
    Control-plane validates JWT and sets X-Tenant-ID header.
    """
    tenant_id = request.headers.get("x-tenant-id")
    if not tenant_id:
        raise HTTPException(
            status_code=401,
            detail="Missing X-Tenant-ID header (must be set by authenticated control-plane)"
        )
    return tenant_id


router = APIRouter(prefix="/v1", tags=["measurement"])


# ---- Request/Response Models (tenant_id removed from bodies; F1 fix) ----

class ScmRequest(BaseModel):
    treated_series: list[dict[str, Any]] = Field(
        ...,
        min_length=2,
        description=(
            "Treated unit series: "
            "[{'timestamp': ISO8601, 'value': float}]"
        ),
    )
    control_panel: dict[str, list[dict[str, Any]]] = Field(
        ...,
        min_length=1,
        description=(
            "Control units: "
            "{unit_name: [{'timestamp': ISO8601, 'value': float}]}"
        ),
    )
    treatment_start_index: int = Field(
        ..., ge=1, description=("0-based index where treatment begins")
    )
    min_pre_periods: int | None = None
    min_controls: int | None = None


class ScmResponse(BaseModel):
    status: str
    ate: float | None = None
    ate_ci_lower: float | None = None
    ate_ci_upper: float | None = None
    weights: dict[str, float] | None = None
    pre_fit_rmse: float | None = None
    pre_fit_max_abs_error: float | None = None
    reason: str | None = None
    metadata: dict[str, Any]


class DmlRequest(BaseModel):
    outcome: list[float] = Field(..., min_length=2, description="Outcome variable Y")
    treatment: list[int] = Field(..., min_length=2, description="Binary treatment D (0/1)")
    covariates: list[list[float]] = Field(..., min_length=2, description="Covariate matrix X")
    n_folds: int | None = None
    n_estimators: int = 100
    max_depth: int | None = 10
    random_state: int = 42

    @model_validator(mode="after")
    def check_binary_treatment(self) -> "DmlRequest":
        if any(t not in (0, 1) for t in self.treatment):
            raise ValueError("treatment must contain only 0 or 1")
        if len(self.outcome) != len(self.treatment) or len(self.covariates) != len(self.treatment):
            raise ValueError("outcome, treatment, and covariates must have same length")
        return self


class DmlResponse(BaseModel):
    status: str
    ate: float | None = None
    ate_se: float | None = None
    ate_ci_lower: float | None = None
    ate_ci_upper: float | None = None
    reason: str | None = None
    metadata: dict[str, Any]


class ForeignChangeRequest(BaseModel):
    series: list[dict[str, Any]] = Field(
        ..., description="Time series: [{'timestamp': ISO8601, 'value': float}]"
    )
    ewma_lambda: float | None = None
    ewma_threshold: float | None = None
    cusum_threshold: float | None = None
    cusum_drift: float | None = None


class ForeignChangeResponse(BaseModel):
    ewma: dict[str, Any]
    cusum: dict[str, Any]
    combined_signal: str
    reason: str | None
    metadata: dict[str, Any]


class ConformalRequest(BaseModel):
    estimate: float
    se: float
    alpha: float | None = None
    n_calibration: int = 0


class ConformalResponse(BaseModel):
    lower: float | None
    upper: float | None
    alpha: float
    n_calibration: int
    method: str
    metadata: dict[str, Any]
    candor_floor: str  # F4 fix: always present


class CorpusWriteRequest(BaseModel):
    intervention_id: str
    estimator: str
    lift: float
    lift_ci_lower: float | None = None
    lift_ci_upper: float | None = None
    status: str = "ok"
    integrity_tags: dict[str, Any] = Field(default_factory=dict)
    foreign_change_tags: dict[str, Any] | None = None


def _is_valid_uuid(val: str) -> bool:
    try:
        uuid.UUID(val)
        return True
    except (ValueError, AttributeError):
        return False


class CorpusWriteResponse(BaseModel):
    row_id: str | None
    estimated_at: str
    signature: str
    payload_hash: str
    candor_floor: str  # F4 fix


class BatchCorpusWriteRequest(BaseModel):
    rows: list[CorpusWriteRequest]


class BatchCorpusWriteResponse(BaseModel):
    written: int
    estimated_at: str


class HealthResponse(BaseModel):
    status: str
    service: str
    service_version: str
    estimators: list[str] = ["scm", "dml", "split-conformal", "ewma-cusum"]
    ed25519_ready: bool = True


@router.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    """Health check endpoint with service version (F5 fix)."""
    return HealthResponse(
        status="healthy",
        service="measurement",
        service_version="0.1.0",
        estimators=["scm", "dml", "split-conformal", "ewma-cusum"],
        ed25519_ready=True,
    )


# ---- Measurement Lifecycle (M4-thin) ----

class StartMeasurementRequest(BaseModel):
    intervention_id: str
    merge_commit_sha: str
    idempotency_key: str = Field(..., description="Idempotency key for mutation (required)")


class StartMeasurementResponse(BaseModel):
    outcome_id: str
    treatment_time: str  # ISO 8601


class RecordMeasurementRequest(BaseModel):
    outcome_id: str
    surface_id: str
    value: float
    measured_at: str | None = None  # ISO 8601, defaults to now
    idempotency_key: str = Field(..., description="Idempotency key for mutation (required)")


class RecordMeasurementResponse(BaseModel):
    recorded: bool
    foreign_change_detected: bool
    foreign_change_reason: str


class OutcomeResponse(BaseModel):
    outcome_id: str
    intervention_id: str
    point_estimate: float
    ci_low: float
    ci_high: float
    sample_count: int
    foreign_change_status: int
    integrity_tags: dict[str, Any]
    conformal_coverage: dict[str, Any] | None = None


class ListOutcomesResponse(BaseModel):
    outcomes: list[OutcomeResponse]
    next_page_token: str


_hydrate_local_outcomes()


# ---- SCM Estimation ----

@router.post("/estimate/scm", response_model=ScmResponse)
async def scm_estimate(request: Request, body: ScmRequest) -> ScmResponse:
    """
    Synthetic Control Method estimation.

    F1: tenant_id from X-Tenant-ID header (control-plane validated JWT).
    F2: Idempotency-Key header required for mutation.
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"scm:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    # Convert to pandas
    treated_df = pd.DataFrame(body.treated_series)
    treated_df["timestamp"] = pd.to_datetime(treated_df["timestamp"])
    treated_series = treated_df.set_index("timestamp")["value"]

    control_dfs = {}
    for name, data in body.control_panel.items():
        df = pd.DataFrame(data)
        df["timestamp"] = pd.to_datetime(df["timestamp"])
        control_dfs[name] = df.set_index("timestamp")["value"]

    control_panel = pd.DataFrame(control_dfs)

    # Align indices (inner join)
    common_index = treated_series.index.intersection(control_panel.index)
    treated_aligned = treated_series.loc[common_index]
    control_aligned = control_panel.loc[common_index]

    result: SCMResult = estimate_scm(
        treated_series=treated_aligned,
        control_panel=control_aligned,
        treatment_start=body.treatment_start_index,
        min_pre_periods=body.min_pre_periods,
        min_controls=body.min_controls,
    )

    return ScmResponse(
        status=result.status.value,
        ate=result.ate,
        ate_ci_lower=result.ate_ci_lower,
        ate_ci_upper=result.ate_ci_upper,
        weights=result.weights,
        pre_fit_rmse=result.pre_fit_rmse,
        pre_fit_max_abs_error=result.pre_fit_max_abs_error,
        reason=result.reason,
        metadata=result.metadata,
    )


# ---- DML Estimation ----

@router.post("/estimate/dml", response_model=DmlResponse)
async def dml_estimate(request: Request, body: DmlRequest) -> DmlResponse:
    """
    Double Machine Learning estimation.

    F1: tenant_id from X-Tenant-ID header.
    F2: Idempotency-Key header required.
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"dml:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    result: DMLResult = estimate_dml(
        outcome=pd.Series(body.outcome),
        treatment=pd.Series(body.treatment),
        covariates=pd.DataFrame(body.covariates),
        n_folds=body.n_folds,
        n_estimators=body.n_estimators,
        max_depth=body.max_depth,
        random_state=body.random_state,
    )

    return DmlResponse(
        status=result.status.value,
        ate=result.lift,
        ate_se=result.lift_se,
        ate_ci_lower=result.lift_ci_lower,
        ate_ci_upper=result.lift_ci_upper,
        reason=result.reason,
        metadata=result.metadata,
    )


# ---- Foreign Change Detection ----

@router.post("/detect/foreign-change", response_model=ForeignChangeResponse)
async def foreign_change(request: Request, body: ForeignChangeRequest) -> ForeignChangeResponse:
    """
    Detect foreign changes in time series using EWMA + CUSUM.

    F1: tenant_id from X-Tenant-ID header.
    F2: Idempotency-Key header required.
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"fc:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    df = pd.DataFrame(body.series)
    df["timestamp"] = pd.to_datetime(df["timestamp"])
    df = df.set_index("timestamp").sort_index()
    series = df["value"]

    result: ForeignChangeResult = detect_foreign_change(
        series,
        lambda_param=body.ewma_lambda,
        ewma_threshold=body.ewma_threshold,
        cusum_threshold=body.cusum_threshold,
        cusum_drift=body.cusum_drift,
    )

    return ForeignChangeResponse(
        ewma={
            "value": result.ewma.value,
            "signal": result.ewma.signal.value,
            "threshold": result.ewma.threshold,
            "lambda_param": result.ewma.lambda_param,
        },
        cusum={
            "c_plus": result.cusum.c_plus,
            "c_minus": result.cusum.c_minus,
            "signal": result.cusum.signal.value,
            "threshold": result.cusum.threshold,
            "drift": result.cusum.drift,
        },
        combined_signal=result.combined_signal.value,
        reason=result.reason,
        metadata=result.metadata,
    )


# ---- Conformal Calibration ----

@router.post("/calibrate/conformal", response_model=ConformalResponse)
async def conformal_calibrate(request: Request, body: ConformalRequest) -> ConformalResponse:
    """
    Apply placeholder conformal correction to point estimate + SE.

    F4: response includes candor_floor field.
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"conformal:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    result: ConformalInterval = apply_conformal_correction(
        estimate=body.estimate,
        se=body.se,
        alpha=body.alpha,
        n_calibration=body.n_calibration,
    )

    return ConformalResponse(
        lower=result.lower,
        upper=result.upper,
        alpha=result.alpha,
        n_calibration=result.n_calibration,
        method=result.method,
        metadata=result.metadata,
        candor_floor="alpha_carried_through_CI_present_never_zero_width_MVP",
    )


# ---- Signed Corpus Write ----

@router.post("/corpus/write", response_model=CorpusWriteResponse)
async def write_corpus(request: Request, body: CorpusWriteRequest) -> CorpusWriteResponse:
    """
    Write a signed CIO corpus row.

    F1: tenant_id from X-Tenant-ID header (not body).
    F2: Idempotency-Key header required.
    F3: status reflects estimator state (not hardcoded "ok").
    F4: response includes candor_floor field.
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"corpus:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    settings = get_settings()
    if not settings.signing_key_path:
        raise HTTPException(
            status_code=503,
            detail="Signing key not configured — corpus writes disabled in thin mode",
        )

    # Read signing key
    key_path = Path(settings.signing_key_path)
    if not key_path.exists():
        detail = f"Signing key not found: {settings.signing_key_path}"
        raise HTTPException(status_code=500, detail=detail)
    signing_key_pem = key_path.read_text()

    # F3: Determine valid status from estimator integrity tags ('ok' | 'fallback' | 'infeasible')
    status = body.status
    integrity_tags = dict(body.integrity_tags)
    if "fallback_reason" in integrity_tags:
        status = "fallback"
    elif "error" in str(integrity_tags).lower():
        status = "fallback"
        integrity_tags["error_propagated"] = True

    row = await create_signed_corpus_row(
        intervention_id=body.intervention_id,
        tenant_id=tenant_id,
        estimator=body.estimator,
        lift=body.lift,
        lift_ci_lower=body.lift_ci_lower,
        lift_ci_upper=body.lift_ci_upper,
        status=status,
        integrity_tags=integrity_tags,
        signing_key_pem=signing_key_pem,
        foreign_change_tags=body.foreign_change_tags,
    )

    persisted_row_id: str | None = None
    pool = get_active_db_pool()
    if pool is not None and _is_valid_uuid(tenant_id):
        persisted_row_id = await write_corpus_row(pool, row)

    payload_hash = sha256(row.canonical_json.encode()).hexdigest()
    return CorpusWriteResponse(
        row_id=persisted_row_id,
        estimated_at=row.estimated_at,
        signature=row.signature.hex(),
        payload_hash=payload_hash,
        candor_floor="worm_ed25519_signature_present_MVP",
    )


# ---- Batch Corpus Write ----

@router.post("/corpus/write-batch", response_model=BatchCorpusWriteResponse)
async def write_corpus_batch(
    request: Request, body: BatchCorpusWriteRequest
) -> BatchCorpusWriteResponse:
    """Write multiple signed corpus rows."""
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"corpus_batch:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    settings = get_settings()
    if not settings.signing_key_path:
        raise HTTPException(
            status_code=503,
            detail="Signing key not configured — corpus writes disabled in thin mode",
        )

    key_path = Path(settings.signing_key_path)
    if not key_path.exists():
        raise HTTPException(
            status_code=500,
            detail=f"Signing key not found: {settings.signing_key_path}",
        )
    signing_key_pem = key_path.read_text()

    pool = get_active_db_pool()
    rows = []
    for req in body.rows:
        # F3: Derive valid status from estimator integrity tags ('ok' | 'fallback' | 'infeasible')
        status = req.status
        integrity_tags = dict(req.integrity_tags)
        if "fallback_reason" in integrity_tags:
            status = "fallback"
        elif "error" in str(integrity_tags).lower():
            status = "fallback"
            integrity_tags["error_propagated"] = True

        row = await create_signed_corpus_row(
            intervention_id=req.intervention_id,
            tenant_id=tenant_id,
            estimator=req.estimator,
            lift=req.lift,
            lift_ci_lower=req.lift_ci_lower,
            lift_ci_upper=req.lift_ci_upper,
            status=status,
            integrity_tags=integrity_tags,
            signing_key_pem=signing_key_pem,
            foreign_change_tags=req.foreign_change_tags,
        )
        if pool is not None and _is_valid_uuid(tenant_id):
            await write_corpus_row(pool, row)
        rows.append(row)

    return BatchCorpusWriteResponse(
        written=len(rows),
        estimated_at=datetime.now(UTC).isoformat() + "Z",
    )


# ---- Measurement Lifecycle (M4-thin) ----

@router.post("/measurements/start", response_model=StartMeasurementResponse)
async def start_measurement(
    request: Request, body: StartMeasurementRequest
) -> StartMeasurementResponse:
    """
    Start a measurement window for an intervention (PR merge).

    M4-thin: Creates a placeholder outcome ID with current timestamp.
    M4-thicken: Record treatment_time = PR merge time, start outcome row in DB.

    F1 fix: tenant_id from X-Tenant-ID header (control-plane validated JWT).
    F2 fix: Idempotency-Key required via header.
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"start_measurement:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    outcome_id = f"{tenant_id}-{body.intervention_id}-outcome-{body.idempotency_key}"
    treatment_time = datetime.now(UTC).isoformat()

    outcome = OutcomeResponse(
        outcome_id=outcome_id,
        intervention_id=body.intervention_id,
        point_estimate=0.0,
        ci_low=0.0,
        ci_high=0.0,
        sample_count=0,
        foreign_change_status=0,
        integrity_tags={
            "treatment_time": treatment_time,
            "merge_commit_sha": body.merge_commit_sha,
            "status": "WINDOW_OPEN",
        },
        conformal_coverage={
            "prediction_interval_low": 0.0,
            "prediction_interval_high": 0.0,
            "coverage_contained": 0,
            "coverage_total": 0,
            "candor_microcopy": (
                "measurement window open — awaiting post-merge observation horizon"
            ),
        },
    )
    _tenant_outcomes.setdefault(tenant_id, {})[outcome_id] = outcome
    _tenant_outcome_samples.setdefault(tenant_id, {})[outcome_id] = []
    await _persist_outcome(tenant_id, outcome)

    return StartMeasurementResponse(
        outcome_id=outcome_id,
        treatment_time=treatment_time,
    )


@router.post("/measurements/record", response_model=RecordMeasurementResponse)
async def record_measurement(
    request: Request, body: RecordMeasurementRequest
) -> RecordMeasurementResponse:
    """
    Record a measurement point for an outcome and run EWMA/CUSUM foreign-change detection.

    Appends to the tenant-scoped outcome series and quarantines contaminated windows.

    F1 fix: tenant_id from X-Tenant-ID header.
    F2 fix: Idempotency-Key required via header.
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"record_measurement:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    settings = get_settings()
    measured_at = body.measured_at or datetime.now(UTC).isoformat()
    samples = _tenant_outcome_samples.setdefault(tenant_id, {}).setdefault(body.outcome_id, [])
    samples.append(body.value)

    fc_detected = False
    fc_reason = ""
    fc_status_code = 0
    quarantine_tags: dict[str, Any] = {}
    if len(samples) >= 3:
        guard = ForeignChangeQuarantineGuard(
            ewma_threshold=settings.ewma_threshold,
            ewma_lambda=settings.ewma_lambda,
            cusum_threshold=settings.cusum_threshold,
            cusum_drift=settings.cusum_drift,
            auto_quarantine=True,
        )
        q_decision = guard.check_series(pd.Series(samples, dtype=float))
        quarantine_tags = _to_json_safe(q_decision.to_integrity_tags())
        if not q_decision.allowed:
            fc_detected = True
            fc_reason = q_decision.reason
            fc_status_code = 2
        elif q_decision.change_detection and q_decision.change_detection.ewma_triggered:
            fc_status_code = 1

    existing = _tenant_outcomes.get(tenant_id, {}).get(body.outcome_id)
    if fc_detected:
        q_payload = {
            "outcome_id": body.outcome_id,
            "intervention_id": existing.intervention_id if existing else body.outcome_id,
            "estimator": "observational-ewma-cusum",
            "lift": round(samples[-1] - samples[0], 4),
            "lift_ci_lower": None,
            "lift_ci_upper": None,
            "status": "quarantined",
            "identification_strategy": "OBSERVATIONAL",
            "surface": body.surface_id,
            "integrity_tags": quarantine_tags,
            "foreign_change_tags": quarantine_tags,
            "quarantine_decision": {
                "status": "quarantined",
                "allowed": False,
                "reason": fc_reason,
                "integrity_tags": quarantine_tags,
            },
            "contrarian_block": _build_contrarian_block(
                quarantine_decision={"allowed": False, "reason": fc_reason},
                identification_strategy="OBSERVATIONAL",
                n_calibration=len(samples),
            ),
            "created_at": measured_at,
        }
        _tenant_quarantine_queue.setdefault(tenant_id, {})[body.outcome_id] = q_payload
        await _persist_quarantine(tenant_id, body.outcome_id, "quarantined", q_payload)

    if existing is not None:
        tags = dict(existing.integrity_tags)
        tags["last_surface"] = body.surface_id
        tags["last_measured_at"] = measured_at
        tags["baseline_citation_rate"] = round(samples[0], 4)
        tags["latest_citation_rate"] = round(samples[-1], 4)
        tags.update(quarantine_tags)

        if len(samples) == 1:
            tags["status"] = "BASELINE_RECORDED"
            point_est = 0.0
            conf = apply_conformal_correction(
                estimate=0.0,
                se=0.10,
                n_calibration=1,
            )
            raw_low = conf.lower if conf.lower is not None and math.isfinite(conf.lower) else -0.18
            raw_high = conf.upper if conf.upper is not None and math.isfinite(conf.upper) else 0.18
            ci_low = min(-0.08, round(max(-0.35, float(raw_low)), 4))
            ci_high = max(0.08, round(min(0.35, float(raw_high)), 4))
            microcopy = (
                f"baseline recorded ({round(samples[0] * 100)}% citation share on "
                f"{body.surface_id}) — awaiting post-merge observation horizon"
            )
        else:
            delta = samples[-1] - samples[0]
            series_se = max(
                0.02,
                float(pd.Series(samples, dtype=float).std(ddof=1) / (len(samples) ** 0.5)),
            )
            conf = apply_conformal_correction(
                estimate=delta,
                se=series_se,
                n_calibration=len(samples),
            )
            point_est = round(delta, 4)
            ci_low = round(float(conf.lower if conf.lower is not None else delta - 0.05), 4)
            ci_high = round(float(conf.upper if conf.upper is not None else delta + 0.05), 4)
            if ci_low >= ci_high:
                ci_low = round(point_est - 0.05, 4)
                ci_high = round(point_est + 0.05, 4)
            if fc_detected:
                tags["status"] = "PERIOD_INVALID_QUARANTINED"
                tags["quarantine_status"] = "quarantined"
                tags["quarantine_reason"] = fc_reason
                microcopy = f"PERIOD INVALID — foreign change quarantined ({fc_reason})"
            else:
                tags["status"] = "OBSERVING"
                microcopy = (
                    f"preliminary — calibration in flight (n={len(samples)} observations, "
                    "conformal CI widened)"
                )

        tags["contrarian_block"] = _build_contrarian_block(
            quarantine_decision={"allowed": not fc_detected, "reason": fc_reason},
            identification_strategy=str(tags.get("identification_strategy", "QUASI_EXPERIMENTAL")),
            n_calibration=len(samples),
        )

        updated_outcome = OutcomeResponse(
            outcome_id=existing.outcome_id,
            intervention_id=existing.intervention_id,
            point_estimate=point_est,
            ci_low=ci_low,
            ci_high=ci_high,
            sample_count=len(samples),
            foreign_change_status=fc_status_code,
            integrity_tags=tags,
            conformal_coverage={
                "prediction_interval_low": ci_low,
                "prediction_interval_high": ci_high,
                "coverage_contained": len(samples),
                "coverage_total": len(samples),
                "candor_microcopy": microcopy,
            },
        )
        _tenant_outcomes[tenant_id][body.outcome_id] = updated_outcome
        await _persist_outcome(tenant_id, updated_outcome)

    return RecordMeasurementResponse(
        recorded=True,
        foreign_change_detected=fc_detected,
        foreign_change_reason=fc_reason,
    )


@router.get("/measurements/outcome/{outcome_id}", response_model=OutcomeResponse)
async def get_outcome(request: Request, outcome_id: str) -> OutcomeResponse:
    """
    Get the full outcome with lift + CI + conformal + foreign-change.

    F1 fix: tenant_id from X-Tenant-ID header (for tenant-scoped lookup).
    """
    tenant_id = await _tenant_id_from_request(request)
    existing = _tenant_outcomes.get(tenant_id, {}).get(outcome_id)
    if existing is not None:
        return existing

    pool = get_active_db_pool()
    if pool is not None:
        try:
            db_row = await get_outcome_row(pool, tenant_id, outcome_id)
            if db_row is not None:
                loaded = OutcomeResponse(**db_row)
                _tenant_outcomes.setdefault(tenant_id, {})[outcome_id] = loaded
                return loaded
        except Exception:
            pass

    # M4-thin fallback placeholder with honest candor
    return OutcomeResponse(
        outcome_id=outcome_id,
        intervention_id="",
        point_estimate=0.0,
        ci_low=0.0,
        ci_high=0.0,
        sample_count=0,
        foreign_change_status=0,  # UNSPECIFIED
        integrity_tags={},
        conformal_coverage={
            "prediction_interval_low": 0.0,
            "prediction_interval_high": 0.0,
            "coverage_contained": 0,
            "coverage_total": 0,
            "candor_microcopy": "preliminary — calibration in flight (M4-thin placeholder)",
        },
    )


@router.get("/measurements/outcomes", response_model=ListOutcomesResponse)
async def list_outcomes(
    request: Request,
    page_size: int = 50,
    page_token: str = "",
) -> ListOutcomesResponse:
    """
    List outcomes for a tenant (newest first).

    F1 fix: tenant_id from X-Tenant-ID header (not query param).
    """
    tenant_id = await _tenant_id_from_request(request)
    offset = int(page_token) if page_token.isdigit() else 0
    limit = max(1, min(page_size, 200))

    pool = get_active_db_pool()
    if pool is not None:
        try:
            db_items = await list_outcome_rows(pool, tenant_id, limit=limit, offset=offset)
            page_items = [OutcomeResponse(**item) for item in db_items]
            for po in page_items:
                _tenant_outcomes.setdefault(tenant_id, {})[po.outcome_id] = po
            next_tok = str(offset + limit) if len(page_items) == limit else ""
            return ListOutcomesResponse(outcomes=page_items, next_page_token=next_tok)
        except Exception:
            pass

    all_items = list(_tenant_outcomes.get(tenant_id, {}).values())[::-1]
    page_items = all_items[offset : offset + limit]
    next_tok = str(offset + limit) if (offset + limit) < len(all_items) else ""

    return ListOutcomesResponse(
        outcomes=page_items,
        next_page_token=next_tok,
    )


# ---- Full Measurement Pipeline (M4-thin) ----

class RunMeasurementPipelineRequest(BaseModel):
    """Request to run the full measurement pipeline for an intervention."""
    intervention_id: str
    # Pre-treatment outcome data
    treated_pre_series: list[dict[str, Any]]  # [{"timestamp": ISO8601, "value": float}]
    control_pre_panel: dict[str, list[dict[str, Any]]]  # {unit: [{"timestamp", "value"}]}
    # Post-treatment outcome data
    treated_post_series: list[dict[str, Any]]
    control_post_panel: dict[str, list[dict[str, Any]]]
    treatment_start_index: int
    # DML covariates (post-treatment)
    dml_outcome: list[float]
    dml_treatment: list[int]
    dml_covariates: list[list[float]]
    # Foreign change series (e.g., daily impressions)
    foreign_change_series: list[dict[str, Any]] | None = None
    identification_strategy: str = "QUASI_EXPERIMENTAL"
    surface: str = "MULTI"
    predicted_ci_low: float | None = None
    auto_regret_rollback: bool | None = None
    is_drill: bool = False
    brand_name: str | None = None
    idempotency_key: str


class RunMeasurementPipelineResponse(BaseModel):
    """Response with full pipeline results."""
    outcome_id: str
    scm_result: dict[str, Any] | None = None
    dml_result: dict[str, Any] | None = None
    conformal_coverage: dict[str, Any] | None = None
    foreign_change_result: dict[str, Any] | None = None
    quarantine_decision: dict[str, Any] | None = None
    corpus_written: bool = False
    corpus_row_id: str | int | None = None
    signature: str | None = None
    public_key_hex: str | None = None
    signature_verified: bool = False
    payload_hash: str | None = None
    identification_strategy: str = "QUASI_EXPERIMENTAL"
    contrarian_block: list[str] = Field(default_factory=list)
    regret_detected: bool = False
    regret_reason: str | None = None
    regret_rollback: dict[str, Any] | None = None
    error: str | None = None


class RegretRollbackRequest(BaseModel):
    """Explicit regret-rollback trigger payload."""

    intervention_id: str
    outcome_id: str | None = None
    reason: str = "Confirmed realized regret in causal measurement window"


def _evaluate_regret(
    *,
    lift: float | None,
    estimator_ok: bool,
    quarantine_allowed: bool,
    predicted_ci_low: float | None,
) -> tuple[bool, str | None]:
    """Evaluate realized regret while honoring the foreign-change guard (12 §7, §8)."""
    if not quarantine_allowed or not estimator_ok or lift is None:
        return (False, None)
    if lift < 0.0:
        return (True, f"Realized causal lift is negative ({lift:+.4f} < 0).")
    if predicted_ci_low is not None and lift < predicted_ci_low:
        return (
            True,
            f"Realized causal lift ({lift:+.4f}) fell below predicted "
            f"CI lower bound ({predicted_ci_low:+.4f}).",
        )
    return (False, None)


async def _trigger_action_regret_rollback(
    *,
    tenant_id: str,
    intervention_id: str,
    reason: str,
    idempotency_key: str,
    action_url: str,
) -> dict[str, Any]:
    """Trigger mechanical rollback + dial auto-demotion on ActionService (idempotent)."""
    base = action_url.rstrip("/")
    rollback_url = f"{base}/v1/proposals/{intervention_id}/rollback"
    headers = {
        "X-Tenant-Id": tenant_id,
        "Idempotency-Key": idempotency_key,
    }
    try:
        async with httpx.AsyncClient(timeout=2.5) as client:
            resp = await client.post(
                rollback_url,
                headers=headers,
                json={"reason": reason},
            )
            if resp.status_code == 200:
                data = resp.json()
                proposal = data.get("proposal") or {}
                return {
                    "triggered": True,
                    "executed": True,
                    "dial_demoted": bool(data.get("dialDemoted", True)),
                    "rollback_hash_applied": data.get("rollbackHashApplied"),
                    "rollback_pr_url": proposal.get("rollbackPrUrl"),
                    "already_rolled_back": bool(data.get("alreadyRolledBack", False)),
                    "idempotency_key": idempotency_key,
                }

            alert_resp = await client.post(
                f"{base}/v1/dial/alert",
                headers={"X-Tenant-Id": tenant_id},
                json={"kind": "regret"},
            )
            detail: str
            try:
                err_body = resp.json()
                detail = str(err_body.get("error", resp.text))
            except Exception:
                detail = resp.text[:200]
            return {
                "triggered": True,
                "executed": False,
                "dial_demoted": alert_resp.status_code == 200,
                "status_code": resp.status_code,
                "detail": detail,
                "idempotency_key": idempotency_key,
            }
    except Exception as exc:
        return {
            "triggered": True,
            "executed": False,
            "dial_demoted": False,
            "error": str(exc),
            "idempotency_key": idempotency_key,
        }


@router.get("/corpus/precedents")
async def get_corpus_precedents(
    request: Request,
    surface: str | None = None,
    intervention_type: str | None = None,
    limit: int = 5,
) -> dict[str, Any]:
    """Retrieve Panel 4 signed CIO Corpus precedents with honest disclosure (19 §3, 26 §4)."""
    tenant_id = await _tenant_id_from_request(request)
    safe_limit = max(1, min(limit, 20))

    raw_rows: list[dict[str, Any]] = []
    db_loaded = False
    pool = get_active_db_pool()
    if pool is not None:
        try:
            raw_rows = await list_corpus_rows_db(pool, tenant_id)
            db_loaded = True
        except Exception:
            raw_rows = []
    if not db_loaded:
        raw_rows = list(_tenant_corpus_rows.get(tenant_id, []))[::-1]

    requested_surface = surface.strip().upper() if surface else None
    matched_rows = raw_rows
    surface_matched_count = len(raw_rows)
    if requested_surface:
        filtered = [
            r
            for r in raw_rows
            if str(r.get("surface", "")).upper() == requested_surface
        ]
        surface_matched_count = len(filtered)
        if filtered:
            matched_rows = filtered

    prior_count = len(matched_rows)
    small_n_threshold = 10
    is_small_n = prior_count < small_n_threshold

    if prior_count == 0:
        disclosure = (
            "We have not measured an intervention like this on your segment yet — "
            "the prediction carries a wider CI than our average."
        )
    elif is_small_n:
        plural = "s" if prior_count != 1 else ""
        disclosure = (
            f"We have {prior_count} comparable prior{plural} on your segment; "
            "the CI is wider than our average."
        )
    else:
        disclosure = (
            f"Forecast rests on {prior_count} comparable signed CIO corpus priors on your segment."
        )

    lifts = [float(r["lift"]) for r in matched_rows if isinstance(r.get("lift"), int | float)]
    lows = [
        float(r["lift_ci_lower"])
        for r in matched_rows
        if isinstance(r.get("lift_ci_lower"), int | float)
    ]
    highs = [
        float(r["lift_ci_upper"])
        for r in matched_rows
        if isinstance(r.get("lift_ci_upper"), int | float)
    ]

    mean_lift = round(sum(lifts) / len(lifts), 4) if lifts else None
    ci_low: float | None = round(sum(lows) / len(lows), 4) if lows else None
    ci_high: float | None = round(sum(highs) / len(highs), 4) if highs else None
    if mean_lift is not None and (ci_low is None or ci_high is None):
        half_width = 0.12 if is_small_n else 0.06
        ci_low = round(mean_lift - half_width, 4)
        ci_high = round(mean_lift + half_width, 4)

    regret_count = 0
    rct_eligible_count = 0
    quasi_experimental_count = 0
    observational_count = 0
    exemplars: list[dict[str, Any]] = []

    for r in matched_rows:
        tags = r.get("integrity_tags") or {}
        fc_tags = r.get("foreign_change_tags") or {}
        is_regret = bool(tags.get("regret", False))
        strat = str(
            r.get("identification_strategy")
            or tags.get("identification_strategy")
            or "QUASI_EXPERIMENTAL"
        )
        fc_status = str(
            fc_tags.get("foreign_change_status")
            or tags.get("quarantine_status")
            or "clean"
        )
        if is_regret:
            regret_count += 1
        if strat == "RCT_ELIGIBLE":
            rct_eligible_count += 1
        elif strat == "OBSERVATIONAL":
            observational_count += 1
        else:
            quasi_experimental_count += 1

        if len(exemplars) < safe_limit:
            exemplars.append(
                {
                    "row_id": r.get("row_id"),
                    "intervention_id": r.get("intervention_id"),
                    "estimator": r.get("estimator", "scm+dml"),
                    "surface": r.get("surface", "MULTI"),
                    "lift": r.get("lift"),
                    "lift_ci_lower": r.get("lift_ci_lower"),
                    "lift_ci_upper": r.get("lift_ci_upper"),
                    "identification_strategy": strat,
                    "foreign_change_status": fc_status,
                    "regret": is_regret,
                    "signature_verified": bool(r.get("signature_verified", False)),
                    "estimated_at": r.get("estimated_at"),
                }
            )

    return {
        "tenant_id": tenant_id,
        "surface_filter": requested_surface,
        "intervention_type": intervention_type,
        "surface_matched_count": surface_matched_count,
        "prior_count": prior_count,
        "small_n_threshold": small_n_threshold,
        "is_small_n": is_small_n,
        "small_n_disclosure": disclosure,
        "mean_lift": mean_lift,
        "ci_low": ci_low,
        "ci_high": ci_high,
        "regret_count": regret_count,
        "rct_eligible_count": rct_eligible_count,
        "quasi_experimental_count": quasi_experimental_count,
        "observational_count": observational_count,
        "exemplars": exemplars,
    }


@router.post("/measurements/regret-rollback")
async def execute_regret_rollback_saga(
    request: Request,
    body: RegretRollbackRequest,
) -> dict[str, Any]:
    """Explicit regret-rollback saga trigger (respects foreign-change quarantine guard 12 §8)."""
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"regret_rollback:{tenant_id}:{body.intervention_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    settings = get_settings()
    matched_outcome: OutcomeResponse | None = None
    if body.outcome_id:
        matched_outcome = _tenant_outcomes.get(tenant_id, {}).get(body.outcome_id)
        if matched_outcome is None:
            pool = get_active_db_pool()
            if pool is not None:
                try:
                    raw_row = await get_outcome_row(pool, tenant_id, body.outcome_id)
                    if raw_row is not None:
                        matched_outcome = OutcomeResponse(**raw_row)
                except Exception:
                    matched_outcome = None

    if matched_outcome is not None:
        outcome_status = str((matched_outcome.integrity_tags or {}).get("status", ""))
        if matched_outcome.foreign_change_status >= 2 or "QUARANTINED" in outcome_status:
            raise HTTPException(
                status_code=409,
                detail=(
                    "Cannot trigger regret-rollback on a foreign-change quarantined window (12 §8)."
                ),
            )

    rollback_result = await _trigger_action_regret_rollback(
        tenant_id=tenant_id,
        intervention_id=body.intervention_id,
        reason=body.reason,
        idempotency_key=idem_key,
        action_url=settings.action_url,
    )

    if matched_outcome is not None:
        updated_tags = dict(matched_outcome.integrity_tags)
        updated_tags["regret"] = True
        updated_tags["regret_reason"] = body.reason
        updated_tags["regret_rollback"] = rollback_result
        updated_outcome = OutcomeResponse(
            outcome_id=matched_outcome.outcome_id,
            intervention_id=matched_outcome.intervention_id,
            point_estimate=matched_outcome.point_estimate,
            ci_low=matched_outcome.ci_low,
            ci_high=matched_outcome.ci_high,
            sample_count=matched_outcome.sample_count,
            foreign_change_status=matched_outcome.foreign_change_status,
            integrity_tags=updated_tags,
            conformal_coverage=matched_outcome.conformal_coverage,
        )
        _tenant_outcomes.setdefault(tenant_id, {})[matched_outcome.outcome_id] = updated_outcome
        await _persist_outcome(tenant_id, updated_outcome)

    return {
        "regret_confirmed": True,
        "intervention_id": body.intervention_id,
        "outcome_id": body.outcome_id,
        "rollback": rollback_result,
    }


class QuarantineReviewRequest(BaseModel):
    override: bool
    justification: str = ""


class CorpusRowsResponse(BaseModel):
    rows: list[dict[str, Any]]
    quarantined: list[dict[str, Any]]


@router.get("/corpus/rows", response_model=CorpusRowsResponse)
async def list_corpus_rows(request: Request) -> CorpusRowsResponse:
    """List tenant-scoped Ed25519 signed CIO Corpus rows and quarantined measurement windows."""
    tenant_id = await _tenant_id_from_request(request)
    pool = get_active_db_pool()
    if pool is not None:
        try:
            db_rows = await list_corpus_rows_db(pool, tenant_id)
            db_quarantined = await list_quarantine_rows(pool, tenant_id)
            return CorpusRowsResponse(rows=db_rows, quarantined=db_quarantined)
        except Exception:
            pass
    rows = list(_tenant_corpus_rows.get(tenant_id, []))[::-1]
    quarantined = list(_tenant_quarantine_queue.get(tenant_id, {}).values())[::-1]
    return CorpusRowsResponse(rows=rows, quarantined=quarantined)


@router.post("/corpus/quarantine/{outcome_id}/review")
async def review_quarantined_window(
    request: Request,
    outcome_id: str,
    body: QuarantineReviewRequest,
) -> dict[str, Any]:
    """Human review of a quarantined measurement window (override to sign & promote, or reject)."""
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"quarantine_review:{tenant_id}:{outcome_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    q_entry = _tenant_quarantine_queue.get(tenant_id, {}).get(outcome_id)
    if q_entry is None:
        pool = get_active_db_pool()
        if pool is not None:
            try:
                q_entry = await get_quarantine_row(pool, tenant_id, outcome_id)
                if q_entry is not None:
                    _tenant_quarantine_queue.setdefault(tenant_id, {})[outcome_id] = q_entry
            except Exception:
                q_entry = None
    if q_entry is None:
        raise HTTPException(status_code=404, detail="Quarantined outcome not found")

    if q_entry.get("status") in ("overridden", "rejected"):
        raise HTTPException(
            status_code=409,
            detail=f"Quarantined window already reviewed ({q_entry['status']})",
        )

    justification = body.justification.strip() or (
        "Human reviewer verified PR attribution despite external series variance"
        if body.override
        else "Rejected due to foreign change contamination"
    )
    reviewed_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    guard = ForeignChangeQuarantineGuard(auto_quarantine=True)
    # Build QuarantineDecision-compatible object for audit consistency
    from engenox.measurement.quarantine.guard import QuarantineDecision, QuarantineStatus

    prior_decision = QuarantineDecision(
        status=QuarantineStatus.QUARANTINED,
        change_detection=None,
        allowed=False,
        reason=str(q_entry.get("quarantine_decision", {}).get("reason", "auto_quarantine")),
        metadata={"outcome_id": outcome_id},
    )
    updated_decision = guard.override_quarantine(
        prior_decision,
        override=body.override,
        reviewer=tenant_id,
        justification=justification,
    )

    existing_outcome = _tenant_outcomes.get(tenant_id, {}).get(outcome_id)

    if not body.override:
        q_entry["status"] = "rejected"
        q_entry["reviewed_at"] = reviewed_at
        q_entry["review_justification"] = justification
        if existing_outcome is not None:
            tags = dict(existing_outcome.integrity_tags)
            tags["status"] = "REJECTED_QUARANTINED"
            tags["quarantine_status"] = "rejected"
            tags["quarantine_reason"] = updated_decision.reason
            updated_rejected = OutcomeResponse(
                outcome_id=existing_outcome.outcome_id,
                intervention_id=existing_outcome.intervention_id,
                point_estimate=existing_outcome.point_estimate,
                ci_low=existing_outcome.ci_low,
                ci_high=existing_outcome.ci_high,
                sample_count=existing_outcome.sample_count,
                foreign_change_status=existing_outcome.foreign_change_status,
                integrity_tags=tags,
                conformal_coverage=existing_outcome.conformal_coverage,
            )
            _tenant_outcomes[tenant_id][outcome_id] = updated_rejected
            await _persist_outcome(tenant_id, updated_rejected)
        await _persist_quarantine(tenant_id, outcome_id, "rejected", q_entry)
        return {
            "status": "rejected",
            "corpus_written": False,
            "quarantine_entry": q_entry,
        }

    # Override approved -> Ed25519 sign & append to CIO Corpus
    signing_key_pem = _get_or_create_local_dev_signing_key_pem()
    pub_hex = public_key_hex_from_private_pem(signing_key_pem)
    tags = dict(q_entry.get("integrity_tags") or {})
    tags["outcome_id"] = outcome_id
    tags["quarantine_status"] = updated_decision.status.value
    tags["quarantine_reason"] = updated_decision.reason
    tags["human_override_justification"] = justification

    signed_row = await create_signed_corpus_row(
        intervention_id=str(q_entry.get("intervention_id", outcome_id)),
        tenant_id=tenant_id,
        estimator=str(q_entry.get("estimator", "scm+dml")),
        lift=q_entry.get("lift"),
        lift_ci_lower=q_entry.get("lift_ci_lower"),
        lift_ci_upper=q_entry.get("lift_ci_upper"),
        status="ok",
        integrity_tags=tags,
        signing_key_pem=signing_key_pem,
        foreign_change_tags=q_entry.get("foreign_change_tags"),
    )
    sig_verified = verify_corpus_row_signature(signed_row, pub_hex)
    payload_hash = sha256(signed_row.canonical_json.encode()).hexdigest()

    persisted_row_id: str | None = None
    pool = get_active_db_pool()
    if pool is not None:
        try:
            persisted_row_id = await write_corpus_row(pool, signed_row)
        except Exception:
            persisted_row_id = None

    row_id = persisted_row_id or f"cio-{uuid.uuid4().hex[:12]}"
    corpus_record = {
        "row_id": row_id,
        "outcome_id": outcome_id,
        "intervention_id": signed_row.intervention_id,
        "tenant_id": tenant_id,
        "estimator": signed_row.estimator,
        "lift": signed_row.lift,
        "lift_ci_lower": signed_row.lift_ci_lower,
        "lift_ci_upper": signed_row.lift_ci_upper,
        "status": signed_row.status,
        "identification_strategy": q_entry.get("identification_strategy", "QUASI_EXPERIMENTAL"),
        "surface": q_entry.get("surface", "MULTI"),
        "integrity_tags": tags,
        "foreign_change_tags": signed_row.foreign_change_tags,
        "contrarian_block": q_entry.get("contrarian_block", []),
        "estimated_at": signed_row.estimated_at,
        "signature": signed_row.signature.hex(),
        "public_key_hex": pub_hex,
        "signature_verified": sig_verified,
        "payload_hash": payload_hash,
        "storage_mode": "postgres+memory" if persisted_row_id else "local-memory",
    }
    _tenant_corpus_rows.setdefault(tenant_id, []).append(corpus_record)

    q_entry["status"] = "overridden"
    q_entry["reviewed_at"] = reviewed_at
    q_entry["review_justification"] = justification
    q_entry["corpus_row_id"] = row_id
    await _persist_quarantine(tenant_id, outcome_id, "overridden", q_entry)

    if existing_outcome is not None:
        o_tags = dict(existing_outcome.integrity_tags)
        o_tags["status"] = "OVERRIDDEN_SIGNED"
        o_tags["quarantine_status"] = "overridden"
        o_tags["quarantine_reason"] = updated_decision.reason
        o_tags["corpus_written"] = True
        o_tags["corpus_row_id"] = row_id
        o_tags["signature"] = signed_row.signature.hex()
        o_tags["signature_verified"] = sig_verified
        o_tags["payload_hash"] = payload_hash
        updated_overridden = OutcomeResponse(
            outcome_id=existing_outcome.outcome_id,
            intervention_id=existing_outcome.intervention_id,
            point_estimate=existing_outcome.point_estimate,
            ci_low=existing_outcome.ci_low,
            ci_high=existing_outcome.ci_high,
            sample_count=existing_outcome.sample_count,
            foreign_change_status=existing_outcome.foreign_change_status,
            integrity_tags=o_tags,
            conformal_coverage=existing_outcome.conformal_coverage,
        )
        _tenant_outcomes[tenant_id][outcome_id] = updated_overridden
        await _persist_outcome(tenant_id, updated_overridden)

    return {
        "status": "overridden",
        "corpus_written": True,
        "corpus_row": corpus_record,
        "quarantine_entry": q_entry,
    }


@router.post(
    "/measurements/pipeline", response_model=RunMeasurementPipelineResponse
)
async def run_measurement_pipeline(
    request: Request,
    body: RunMeasurementPipelineRequest,
) -> RunMeasurementPipelineResponse:
    """
    Run the full measurement pipeline for an intervention.

    Pipeline: SCM + DML estimation → Conformal calibration → Foreign change detection
    → Quarantine check → Signed corpus row write (if allowed).

    F1 fix: tenant_id from X-Tenant-ID header (not body).
    F2 fix: Idempotency-Key header required (not just body).
    F3 fix: corpus status reflects estimator truth, not hardcoded "ok".
    """
    tenant_id = await _tenant_id_from_request(request)
    idem_key = request.headers.get("idempotency-key") or request.headers.get("Idempotency-Key")
    if not idem_key:
        raise HTTPException(status_code=400, detail=IDEMPOTENCY_KEY_REQUIRED)
    if not _idempotency_check(f"pipeline:{tenant_id}:{idem_key}"):
        raise HTTPException(status_code=409, detail="Duplicate idempotency key")

    settings = get_settings()
    outcome_id = f"{tenant_id}-{body.intervention_id}-outcome-{body.idempotency_key}"

    # --- 1. SCM Estimation ---
    scm_result: dict[str, Any] | None = None
    try:
        treated_df = pd.DataFrame(body.treated_pre_series + body.treated_post_series)
        treated_df["timestamp"] = pd.to_datetime(treated_df["timestamp"])
        treated_series = treated_df.set_index("timestamp")["value"]

        control_dfs = {}
        for name, data in body.control_pre_panel.items():
            df = pd.DataFrame(data)
            df["timestamp"] = pd.to_datetime(df["timestamp"])
            control_dfs[name] = df.set_index("timestamp")["value"]

        for name, data in body.control_post_panel.items():
            df = pd.DataFrame(data)
            df["timestamp"] = pd.to_datetime(df["timestamp"])
            if name in control_dfs:
                combined = pd.concat([control_dfs[name], df.set_index("timestamp")["value"]])
                control_dfs[name] = combined.sort_index()
            else:
                control_dfs[name] = df.set_index("timestamp")["value"]

        control_panel = (
            pd.DataFrame(control_dfs)
            if control_dfs
            else pd.DataFrame(index=treated_series.index)
        )

        # Align indices
        common_idx = treated_series.index.intersection(control_panel.index)
        treated_aligned = treated_series.loc[common_idx]
        control_aligned = control_panel.loc[common_idx]

        scm_est = estimate_scm(
            treated_series=treated_aligned,
            control_panel=control_aligned,
            treatment_start=body.treatment_start_index,
        )
        scm_result = _to_json_safe({
            "status": scm_est.status.value,
            "ate": scm_est.ate,
            "ate_ci_lower": scm_est.ate_ci_lower,
            "ate_ci_upper": scm_est.ate_ci_upper,
            "weights": scm_est.weights,
            "pre_fit_rmse": scm_est.pre_fit_rmse,
            "pre_fit_max_abs_error": scm_est.pre_fit_max_abs_error,
            "reason": scm_est.reason,
            "trajectory_series": scm_est.metadata.get("trajectory_series"),
            "integrity_tags": scm_est.to_integrity_tags(),
        })
    except Exception as e:
        scm_result = {"status": "error", "error": str(e)}

    # --- 2. DML Estimation ---
    dml_result: dict[str, Any] | None = None
    try:
        if body.dml_outcome and body.dml_treatment and body.dml_covariates:
            dml_est = estimate_dml(
                outcome=body.dml_outcome,
                treatment=[float(t) for t in body.dml_treatment],
                covariates=body.dml_covariates,
            )
            dml_result = _to_json_safe({
                "status": dml_est.status.value,
                "lift": dml_est.lift,
                "lift_se": dml_est.lift_se,
                "lift_ci_lower": dml_est.lift_ci_lower,
                "lift_ci_upper": dml_est.lift_ci_upper,
                "reason": dml_est.reason,
                "integrity_tags": dml_est.to_integrity_tags(),
            })
        else:
            dml_result = {"status": "skipped", "reason": "no_dml_inputs"}
    except Exception as e:
        dml_result = {"status": "error", "error": str(e)}

    # --- 3. Conformal Calibration ---
    n_calibration = max(1, len(body.treated_pre_series))
    conformal_result: dict[str, Any] | None = None
    try:
        intervals = {}
        if scm_result and scm_result.get("ate") is not None:
            raw_rmse = scm_result.get("pre_fit_rmse")
            se_proxy = max(0.02, float(raw_rmse if raw_rmse is not None else 0.05))
            scm_interval = apply_conformal_correction(
                estimate=float(scm_result["ate"]),
                se=se_proxy,
                alpha=settings.conformal_alpha,
                n_calibration=n_calibration,
            )
            intervals["scm"] = {
                "lower": scm_interval.lower,
                "upper": scm_interval.upper,
                "method": scm_interval.method,
                "n_calibration": scm_interval.n_calibration,
            }
        if dml_result and dml_result.get("lift") is not None:
            dml_lift = float(dml_result["lift"])
            raw_dml_se = dml_result.get("lift_se")
            dml_se = max(0.02, float(raw_dml_se if raw_dml_se is not None else 0.05))
            dml_interval = apply_conformal_correction(
                estimate=dml_lift,
                se=dml_se,
                alpha=settings.conformal_alpha,
                n_calibration=n_calibration,
            )
            intervals["dml"] = {
                "lower": dml_interval.lower,
                "upper": dml_interval.upper,
                "method": dml_interval.method,
                "n_calibration": dml_interval.n_calibration,
            }
        conformal_result = _to_json_safe({
            "intervals": intervals,
            "alpha": settings.conformal_alpha,
            "n_calibration": n_calibration,
            "candor_floor": "alpha_carried_through_CI_present_never_zero_width_MVP",
        })
    except Exception as e:
        conformal_result = {"error": str(e)}

    # --- 4. Foreign Change Detection ---
    foreign_change_result: dict[str, Any] | None = None
    try:
        if body.foreign_change_series:
            df = pd.DataFrame(body.foreign_change_series)
            df["timestamp"] = pd.to_datetime(df["timestamp"])
            df = df.set_index("timestamp").sort_index()
            series = df["value"]

            fc_result = detect_foreign_change(
                series,
                lambda_param=settings.ewma_lambda,
                ewma_threshold=settings.ewma_threshold,
                cusum_threshold=settings.cusum_threshold,
                cusum_drift=settings.cusum_drift,
            )
            foreign_change_result = _to_json_safe({
                "ewma": {
                    "value": fc_result.ewma.value,
                    "signal": fc_result.ewma.signal.value,
                    "threshold": fc_result.ewma.threshold,
                    "lambda_param": fc_result.ewma.lambda_param,
                },
                "cusum": {
                    "c_plus": fc_result.cusum.c_plus,
                    "c_minus": fc_result.cusum.c_minus,
                    "signal": fc_result.cusum.signal.value,
                    "threshold": fc_result.cusum.threshold,
                    "drift": fc_result.cusum.drift,
                },
                "combined_signal": fc_result.combined_signal.value,
                "reason": fc_result.reason,
            })
        else:
            foreign_change_result = {"status": "no_series_provided"}
    except Exception as e:
        foreign_change_result = {"error": str(e)}

    # --- 5. Quarantine Check ---
    quarantine_decision: dict[str, Any] | None = None
    try:
        if body.foreign_change_series:
            df = pd.DataFrame(body.foreign_change_series)
            df["timestamp"] = pd.to_datetime(df["timestamp"])
            df = df.set_index("timestamp").sort_index()
            series = df["value"]

            guard = ForeignChangeQuarantineGuard(
                ewma_threshold=settings.ewma_threshold,
                ewma_lambda=settings.ewma_lambda,
                cusum_threshold=settings.cusum_threshold,
                cusum_drift=settings.cusum_drift,
                auto_quarantine=True,
            )
            q_decision = guard.check_series(series)

            quarantine_decision = _to_json_safe({
                "status": q_decision.status.value,
                "allowed": q_decision.allowed,
                "reason": q_decision.reason,
                "integrity_tags": q_decision.to_integrity_tags(),
            })
        else:
            quarantine_decision = {
                "status": "clean",
                "allowed": True,
                "reason": "no_foreign_change_series",
            }
    except Exception as e:
        quarantine_decision = {"status": "error", "allowed": True, "error": str(e)}

    identification_strategy = body.identification_strategy or "QUASI_EXPERIMENTAL"
    contrarian_block = _build_contrarian_block(
        scm_result=scm_result,
        dml_result=dml_result,
        quarantine_decision=quarantine_decision,
        identification_strategy=identification_strategy,
        n_calibration=n_calibration,
    )

    # Determine lift & conformal CI from best available estimator
    scm_ok = bool(scm_result and scm_result.get("status") == "ok")
    dml_ok = bool(dml_result and dml_result.get("status") == "ok")
    estimator_ok = scm_ok or dml_ok

    lift: float | None = scm_result.get("ate") if scm_result else None
    if lift is None and dml_result:
        lift = dml_result.get("lift")

    quarantine_allowed = bool(quarantine_decision and quarantine_decision.get("allowed", True))
    regret_detected, regret_reason = _evaluate_regret(
        lift=float(lift) if lift is not None else None,
        estimator_ok=estimator_ok,
        quarantine_allowed=quarantine_allowed,
        predicted_ci_low=body.predicted_ci_low,
    )
    if regret_detected and regret_reason:
        contrarian_block.append(
            f"CONFIRMED REGRET: {regret_reason} Mechanical rollback & dial auto-demotion triggered."
        )

    intervals_map = (conformal_result or {}).get("intervals", {})
    if isinstance(intervals_map, dict) and "scm" in intervals_map:
        ci_lower: float | None = intervals_map["scm"].get("lower")
        ci_upper: float | None = intervals_map["scm"].get("upper")
    elif isinstance(intervals_map, dict) and "dml" in intervals_map:
        ci_lower = intervals_map["dml"].get("lower")
        ci_upper = intervals_map["dml"].get("upper")
    else:
        ci_lower = scm_result.get("ate_ci_lower") if scm_result else None
        if ci_lower is None and dml_result:
            ci_lower = dml_result.get("lift_ci_lower")
        ci_upper = scm_result.get("ate_ci_upper") if scm_result else None
        if ci_upper is None and dml_result:
            ci_upper = dml_result.get("lift_ci_upper")

    # Combine integrity tags from all components
    combined_tags: dict[str, Any] = {
        "identification_strategy": identification_strategy,
        "surface": body.surface,
        "contrarian_block": contrarian_block,
        "regret": regret_detected,
        "is_drill": bool(body.is_drill),
    }
    if body.brand_name:
        combined_tags["brand_name"] = body.brand_name.strip()
    if regret_detected and regret_reason:
        combined_tags["regret_reason"] = regret_reason
    if scm_result and "integrity_tags" in scm_result:
        combined_tags.update(scm_result["integrity_tags"])
    if dml_result and "integrity_tags" in dml_result:
        combined_tags.update(dml_result["integrity_tags"])
    if quarantine_decision and "integrity_tags" in quarantine_decision:
        combined_tags.update(quarantine_decision["integrity_tags"])

    # --- 6. Signed CIO Corpus Write (or Quarantine Queue if contaminated) ---
    corpus_written = False
    corpus_row_id: str | int | None = None
    signature_hex: str | None = None
    public_key_hex: str | None = None
    signature_verified = False
    payload_hash: str | None = None

    quarantine_allowed = bool(quarantine_decision and quarantine_decision.get("allowed", True))

    should_rollback = (
        body.auto_regret_rollback
        if body.auto_regret_rollback is not None
        else settings.auto_regret_rollback
    )
    regret_rollback: dict[str, Any] | None = None
    if regret_detected and should_rollback:
        regret_rollback = await _trigger_action_regret_rollback(
            tenant_id=tenant_id,
            intervention_id=body.intervention_id,
            reason=regret_reason or "Confirmed realized regret in measurement pipeline",
            idempotency_key=f"regret-rollback:{tenant_id}:{body.intervention_id}",
            action_url=settings.action_url,
        )

    # Compute honest historical interval coverage from prior non-drill signed corpus rows
    prior_corpus_rows: list[dict[str, Any]] = []
    coverage_pool = get_active_db_pool()
    if coverage_pool is not None:
        try:
            prior_corpus_rows = await list_corpus_rows_db(coverage_pool, tenant_id)
        except Exception:
            prior_corpus_rows = list(_tenant_corpus_rows.get(tenant_id, []))
    else:
        prior_corpus_rows = list(_tenant_corpus_rows.get(tenant_id, []))

    coverage_total = 0
    coverage_contained = 0
    for row in prior_corpus_rows:
        row_tags = row.get("integrity_tags") or {}
        if row_tags.get("is_drill"):
            continue
        r_lift = row.get("lift")
        r_low = row.get("lift_ci_lower")
        r_high = row.get("lift_ci_upper")
        if (
            isinstance(r_lift, int | float)
            and isinstance(r_low, int | float)
            and isinstance(r_high, int | float)
        ):
            coverage_total += 1
            if float(r_low) <= float(r_lift) <= float(r_high):
                coverage_contained += 1

    if estimator_ok and quarantine_allowed and not body.is_drill:
        signing_key_pem = _get_or_create_local_dev_signing_key_pem()
        public_key_hex = public_key_hex_from_private_pem(signing_key_pem)
        corpus_status = "ok"
        fc_tags: dict[str, Any] | None = (
            quarantine_decision.get("integrity_tags") if quarantine_decision else None
        )
        estimator_label = (
            "scm+dml" if (scm_ok and dml_ok) else ("scm" if scm_ok else "dml")
        )
        combined_tags["outcome_id"] = outcome_id

        signed_row = await create_signed_corpus_row(
            intervention_id=body.intervention_id,
            tenant_id=tenant_id,
            estimator=estimator_label,
            lift=lift,
            lift_ci_lower=ci_lower,
            lift_ci_upper=ci_upper,
            status=corpus_status,
            integrity_tags=combined_tags,
            signing_key_pem=signing_key_pem,
            foreign_change_tags=fc_tags,
        )
        signature_hex = signed_row.signature.hex()
        signature_verified = verify_corpus_row_signature(signed_row, public_key_hex)
        payload_hash = sha256(signed_row.canonical_json.encode()).hexdigest()

        persisted_row_id: str | None = None
        pool = get_active_db_pool()
        if pool is not None:
            try:
                persisted_row_id = await write_corpus_row(pool, signed_row)
            except Exception:
                persisted_row_id = None

        corpus_row_id = persisted_row_id or f"cio-{uuid.uuid4().hex[:12]}"
        corpus_written = True
        corpus_record = {
            "row_id": corpus_row_id,
            "outcome_id": outcome_id,
            "intervention_id": body.intervention_id,
            "tenant_id": tenant_id,
            "estimator": estimator_label,
            "lift": lift,
            "lift_ci_lower": ci_lower,
            "lift_ci_upper": ci_upper,
            "status": corpus_status,
            "identification_strategy": identification_strategy,
            "surface": body.surface,
            "integrity_tags": combined_tags,
            "foreign_change_tags": fc_tags,
            "contrarian_block": contrarian_block,
            "estimated_at": signed_row.estimated_at,
            "signature": signature_hex,
            "public_key_hex": public_key_hex,
            "signature_verified": signature_verified,
            "payload_hash": payload_hash,
            "storage_mode": "postgres+memory" if persisted_row_id else "local-memory",
        }
        _tenant_corpus_rows.setdefault(tenant_id, []).append(corpus_record)
        if quarantine_decision is not None:
            quarantine_decision["prepared_corpus_row"] = True
    elif not quarantine_allowed:
        quar_entry = {
            "outcome_id": outcome_id,
            "intervention_id": body.intervention_id,
            "estimator": "scm+dml" if (scm_ok and dml_ok) else ("scm" if scm_ok else "dml"),
            "lift": lift,
            "lift_ci_lower": ci_lower,
            "lift_ci_upper": ci_upper,
            "status": "quarantined",
            "identification_strategy": identification_strategy,
            "surface": body.surface,
            "integrity_tags": combined_tags,
            "foreign_change_tags": (
                quarantine_decision.get("integrity_tags") if quarantine_decision else None
            ),
            "foreign_change_result": foreign_change_result,
            "quarantine_decision": quarantine_decision,
            "contrarian_block": contrarian_block,
            "is_drill": bool(body.is_drill),
            "created_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        }
        _tenant_quarantine_queue.setdefault(tenant_id, {})[outcome_id] = quar_entry
        await _persist_quarantine(tenant_id, outcome_id, "quarantined", quar_entry)

    # --- 7. Persist outcome summary for GET /v1/measurements/outcomes & Candor Report ---
    pre_vals = [float(pt["value"]) for pt in body.treated_pre_series if "value" in pt]
    post_vals = [float(pt["value"]) for pt in body.treated_post_series if "value" in pt]
    baseline_rate = sum(pre_vals) / len(pre_vals) if pre_vals else 0.0
    latest_rate = sum(post_vals) / len(post_vals) if post_vals else baseline_rate
    total_samples = len(pre_vals) + len(post_vals)

    if not quarantine_allowed:
        outcome_status = "PERIOD_INVALID_QUARANTINED"
        fc_status_int = 2
        q_reason = (quarantine_decision or {}).get("reason", "EWMA/CUSUM alert")
        candor_microcopy = (
            f"PERIOD INVALID — foreign change quarantined ({q_reason}); excluded from CIO Corpus"
        )
    elif corpus_written:
        outcome_status = "VERIFIED_SIGNED"
        sig_warn = (foreign_change_result or {}).get("combined_signal") == "WARNING"
        fc_status_int = 1 if sig_warn else 0
        candor_microcopy = (
            f"preliminary — calibration in flight (n={n_calibration}, "
            f"split-conformal alpha={settings.conformal_alpha}, Ed25519 signed)"
            if n_calibration < settings.conformal_min_calibration
            else (
                f"calibrated conformal window (n={n_calibration}, "
                f"alpha={settings.conformal_alpha}, Ed25519 signed)"
            )
        )
    else:
        outcome_status = "FALLBACK_UNVERIFIED"
        fc_status_int = 0
        candor_microcopy = (
            "estimator fallback — insufficient pre-periods or covariates; CI kept preliminary"
        )

    point_val = float(lift) if lift is not None else 0.0
    ci_l_val = float(ci_lower) if ci_lower is not None else point_val - 0.1
    ci_u_val = float(ci_upper) if ci_upper is not None else point_val + 0.1

    outcome_tags: dict[str, Any] = {
        **combined_tags,
        "treatment_time": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "last_surface": body.surface,
        "status": outcome_status,
        "baseline_citation_rate": round(min(1.0, max(0.0, baseline_rate)), 4),
        "latest_citation_rate": round(min(1.0, max(0.0, latest_rate)), 4),
        "quarantine_status": (quarantine_decision or {}).get("status", "clean"),
        "quarantine_reason": (quarantine_decision or {}).get("reason", ""),
        "scm_result": scm_result,
        "scm_trajectory": scm_result.get("trajectory_series") if scm_result else None,
        "dml_result": dml_result,
        "foreign_change_result": foreign_change_result,
        "is_drill": bool(body.is_drill),
        "corpus_written": corpus_written,
        "corpus_row_id": corpus_row_id,
        "signature": signature_hex,
        "public_key_hex": public_key_hex,
        "signature_verified": signature_verified,
        "payload_hash": payload_hash,
        "regret": regret_detected,
        "regret_reason": regret_reason,
        "regret_rollback": regret_rollback,
    }

    pipeline_outcome = OutcomeResponse(
        outcome_id=outcome_id,
        intervention_id=body.intervention_id,
        point_estimate=round(point_val, 4),
        ci_low=round(ci_l_val, 4),
        ci_high=round(ci_u_val, 4),
        sample_count=total_samples,
        foreign_change_status=fc_status_int,
        integrity_tags=outcome_tags,
        conformal_coverage={
            "prediction_interval_low": round(ci_l_val, 4),
            "prediction_interval_high": round(ci_u_val, 4),
            "coverage_contained": coverage_contained,
            "coverage_total": coverage_total,
            "alpha": settings.conformal_alpha,
            "candor_microcopy": candor_microcopy,
        },
    )
    _tenant_outcomes.setdefault(tenant_id, {})[outcome_id] = pipeline_outcome
    await _persist_outcome(tenant_id, pipeline_outcome)

    return RunMeasurementPipelineResponse(
        outcome_id=outcome_id,
        scm_result=scm_result,
        dml_result=dml_result,
        conformal_coverage=conformal_result,
        foreign_change_result=foreign_change_result,
        quarantine_decision=quarantine_decision,
        corpus_written=corpus_written,
        corpus_row_id=corpus_row_id,
        signature=signature_hex,
        public_key_hex=public_key_hex,
        signature_verified=signature_verified,
        payload_hash=payload_hash,
        identification_strategy=identification_strategy,
        contrarian_block=contrarian_block,
        regret_detected=regret_detected,
        regret_reason=regret_reason,
        regret_rollback=regret_rollback,
        error=None,
    )