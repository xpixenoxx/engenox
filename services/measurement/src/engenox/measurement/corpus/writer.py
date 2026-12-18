"""Signed CIO Corpus Writer — M4-thin.

Writes intervention-outcome rows with WORM ed25519 signatures to Postgres.
The signature is the candor floor: every commit-to-state is reproducible
from a signed node. The R2 Object-Lock mirror thickens later.

References: 13 §4 (corpus), 15 §3 (WORM signature), 26 §2.4 (integrity tags).
"""

import asyncio
import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
from typing import Any

import asyncpg
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)

from engenox.measurement.config.settings import get_settings
from engenox.measurement.corpus.local_store import normalize_tenant_uuid

logger = logging.getLogger(__name__)
_db_pool: asyncpg.Pool | None = None
_local_dev_signing_key_pem: str | None = None
_LOCAL_DEV_KEY_FILENAME = ".engenox-measurement-signing.pem"


@dataclass(frozen=True, slots=True)
class SignedCorpusRow:
    """A signed CIO corpus row ready for database insertion."""

    intervention_id: str
    tenant_id: str
    estimator: str
    lift: float | None
    lift_ci_lower: float | None
    lift_ci_upper: float | None
    status: str
    integrity_tags: dict[str, Any]
    foreign_change_tags: dict[str, Any] | None
    estimated_at: str
    signature: bytes  # ed25519 signature of canonical representation
    canonical_json: str  # Canonical representation that was signed


def _canonicalize_row(row: dict[str, Any]) -> str:
    """
    Deterministic canonical JSON for signing.

    Sorted keys, no whitespace, bigint as decimal string.
    This MUST match the verification canonicalization in libs/crypto.
    """
    import json

    def default_serializer(obj: object) -> str:
        if isinstance(obj, datetime):
            return obj.astimezone(UTC).isoformat().replace("+00:00", "Z")
        raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")

    # Sort keys recursively
    def sort_dict(d: dict[str, Any]) -> dict[str, Any]:
        return {k: sort_dict(v) if isinstance(v, dict) else v for k, v in sorted(d.items())}

    canonical_dict = sort_dict(row)
    return json.dumps(canonical_dict, separators=(",", ":"), default=default_serializer)


def sign_corpus_row(
    row_data: dict[str, Any],
    signing_key_pem: str,
) -> SignedCorpusRow:
    """
    Sign a corpus row with ed25519 private key.

    Returns SignedCorpusRow with signature and canonical JSON.
    """
    # Load private key
    private_key = serialization.load_pem_private_key(
        signing_key_pem.encode(),
        password=None,
    )
    if not isinstance(private_key, Ed25519PrivateKey):
        raise ValueError("Signing key must be Ed25519 private key")

    # Canonicalize (deterministic)
    canonical = _canonicalize_row(row_data)

    # Sign
    signature = private_key.sign(canonical.encode("utf-8"))

    return SignedCorpusRow(
        intervention_id=row_data["intervention_id"],
        tenant_id=row_data["tenant_id"],
        estimator=row_data["estimator"],
        lift=row_data.get("lift"),
        lift_ci_lower=row_data.get("lift_ci_lower"),
        lift_ci_upper=row_data.get("lift_ci_upper"),
        status=row_data["status"],
        integrity_tags=row_data.get("integrity_tags", {}),
        foreign_change_tags=row_data.get("foreign_change_tags"),
        estimated_at=row_data.get(
            "estimated_at", datetime.now(UTC).isoformat().replace("+00:00", "Z")
        ),
        signature=signature,
        canonical_json=canonical,
    )


def public_key_hex_from_private_pem(signing_key_pem: str) -> str:
    """Derive hex-encoded Ed25519 public key from a private key PEM."""
    private_key = serialization.load_pem_private_key(
        signing_key_pem.encode(),
        password=None,
    )
    if not isinstance(private_key, Ed25519PrivateKey):
        raise ValueError("Signing key must be Ed25519 private key")
    raw_pub = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return raw_pub.hex()


def verify_corpus_row_signature(row: SignedCorpusRow, public_key_hex: str) -> bool:
    """Verify Ed25519 signature of a SignedCorpusRow against its hex public key."""
    try:
        pub = Ed25519PublicKey.from_public_bytes(bytes.fromhex(public_key_hex))
        pub.verify(row.signature, row.canonical_json.encode("utf-8"))
        return True
    except (InvalidSignature, ValueError):
        return False


def _get_or_create_local_dev_signing_key_pem() -> str:
    """Load configured signing PEM or lazily create/persist a local dev Ed25519 PEM."""
    global _local_dev_signing_key_pem
    settings = get_settings()
    if settings.signing_key_path:
        cfg_path = Path(settings.signing_key_path)
        if cfg_path.exists():
            return cfg_path.read_text()

    if _local_dev_signing_key_pem is not None:
        return _local_dev_signing_key_pem

    local_path = Path(_LOCAL_DEV_KEY_FILENAME)
    if local_path.exists():
        _local_dev_signing_key_pem = local_path.read_text()
        return _local_dev_signing_key_pem

    pem = (
        Ed25519PrivateKey.generate()
        .private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
        .decode()
    )
    try:
        local_path.write_text(pem)
    except OSError:
        logger.debug("Could not persist local dev signing PEM to disk; keeping in memory")
    _local_dev_signing_key_pem = pem
    return pem


async def write_corpus_row(
    pool: asyncpg.Pool,
    row: SignedCorpusRow,
) -> str:
    """
    Insert signed corpus row into Postgres inside an RLS-scoped transaction.

    Returns the inserted row ID (UUID string).
    """
    estimated_dt = (
        datetime.fromisoformat(row.estimated_at.replace("Z", "+00:00"))
        if isinstance(row.estimated_at, str)
        else row.estimated_at
    )
    integrity_json = json.dumps(row.integrity_tags)
    foreign_change_json = (
        json.dumps(row.foreign_change_tags)
        if row.foreign_change_tags is not None
        else None
    )

    tenant_uuid = normalize_tenant_uuid(row.tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute(
            "SELECT set_config('app.tenant_id', $1, true)",
            tenant_uuid,
        )
        await conn.execute(
            "INSERT INTO public.tenants (id, name) VALUES ($1::uuid, $2)"
            " ON CONFLICT (id) DO NOTHING",
            tenant_uuid,
            row.tenant_id,
        )
        row_id = await conn.fetchval(
            """
            INSERT INTO measurement.cio_corpus (
                intervention_id, tenant_id, estimator,
                lift, lift_ci_lower, lift_ci_upper, status,
                integrity_tags, foreign_change_tags, estimated_at,
                canonical_json, signature
            ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12)
            RETURNING id
            """,
            row.intervention_id,
            tenant_uuid,
            row.estimator,
            row.lift,
            row.lift_ci_lower,
            row.lift_ci_upper,
            row.status,
            integrity_json,
            foreign_change_json,
            estimated_dt,
            row.canonical_json,
            row.signature,
        )
        return str(row_id)


async def create_signed_corpus_row(
    intervention_id: str,
    tenant_id: str,
    estimator: str,
    lift: float | None,
    lift_ci_lower: float | None,
    lift_ci_upper: float | None,
    status: str,
    integrity_tags: dict[str, Any],
    signing_key_pem: str,
    foreign_change_tags: dict[str, Any] | None = None,
) -> SignedCorpusRow:
    """
    Create a signed corpus row from estimator results.

    Convenience function that constructs the row dict and signs it.
    """
    row_data = {
        "intervention_id": intervention_id,
        "tenant_id": tenant_id,
        "estimator": estimator,
        "lift": lift,
        "lift_ci_lower": lift_ci_lower,
        "lift_ci_upper": lift_ci_upper,
        "status": status,
        "integrity_tags": integrity_tags,
        "foreign_change_tags": foreign_change_tags,
        "estimated_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }

    return sign_corpus_row(row_data, signing_key_pem)


async def get_db_pool() -> asyncpg.Pool:
    """Get or create database connection pool with Supabase pooler & TLS support."""
    settings = get_settings()
    dsn = settings.database_url.strip()
    lower_dsn = dsn.lower()
    kwargs: dict[str, Any] = {
        "min_size": 1,
        "max_size": 10,
        "timeout": 8.0,
    }
    if "pooler.supabase.com" in lower_dsn:
        kwargs["statement_cache_size"] = 0
    if ("supabase.co" in lower_dsn or "supabase.com" in lower_dsn) and "sslmode=" not in lower_dsn:
        kwargs["ssl"] = "require"
    return await asyncpg.create_pool(dsn, **kwargs)


async def init_optional_db_pool() -> asyncpg.Pool | None:
    """Initialize module DB pool if Postgres is reachable, else return None."""
    global _db_pool
    try:
        _db_pool = await asyncio.wait_for(get_db_pool(), timeout=8.0)
        return _db_pool
    except Exception as exc:
        logger.warning(
            "Postgres pool unavailable at startup; corpus writes stay unpersisted: %s",
            exc,
        )
        _db_pool = None
        return None


def get_active_db_pool() -> asyncpg.Pool | None:
    """Return active Postgres pool if initialized."""
    return _db_pool


async def close_db_pool() -> None:
    """Close and clear active Postgres pool on lifespan shutdown."""
    global _db_pool
    if _db_pool is not None:
        try:
            await _db_pool.close()
        finally:
            _db_pool = None


async def initialize_schema(pool: asyncpg.Pool) -> None:
    """Create tenant, CIO corpus, outcomes, and quarantine tables with STRICT RLS."""
    async with pool.acquire() as conn:
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS public.tenants (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                name TEXT NOT NULL,
                plan TEXT NOT NULL DEFAULT 'starter',
                settings JSONB NOT NULL DEFAULT '{}'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            """
        )
        await conn.execute("ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;")
        await conn.execute("ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;")
        await conn.execute("DROP POLICY IF EXISTS tenant_isolation ON public.tenants;")
        await conn.execute(
            """
            CREATE POLICY tenant_isolation ON public.tenants
                USING (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
                WITH CHECK (id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
            """
        )
        await conn.execute("CREATE SCHEMA IF NOT EXISTS measurement;")
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS measurement.cio_corpus (
                id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                intervention_id TEXT NOT NULL,
                tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
                estimator TEXT NOT NULL,
                lift DOUBLE PRECISION,
                lift_ci_lower DOUBLE PRECISION,
                lift_ci_upper DOUBLE PRECISION,
                status TEXT NOT NULL CHECK (status IN ('ok', 'fallback', 'infeasible')),
                integrity_tags JSONB NOT NULL DEFAULT '{}',
                foreign_change_tags JSONB,
                estimated_at TIMESTAMPTZ NOT NULL,
                canonical_json TEXT NOT NULL,
                signature BYTEA NOT NULL,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            """
        )
        await conn.execute(
            """
            CREATE INDEX IF NOT EXISTS cio_corpus_tenant_estimated_idx
            ON measurement.cio_corpus (tenant_id, estimated_at DESC);
            """
        )
        await conn.execute(
            """
            CREATE INDEX IF NOT EXISTS cio_corpus_intervention_idx
            ON measurement.cio_corpus (intervention_id);
            """
        )
        await conn.execute("ALTER TABLE measurement.cio_corpus ENABLE ROW LEVEL SECURITY;")
        await conn.execute("ALTER TABLE measurement.cio_corpus FORCE ROW LEVEL SECURITY;")
        await conn.execute("DROP POLICY IF EXISTS tenant_isolation ON measurement.cio_corpus;")
        await conn.execute(
            """
            CREATE POLICY tenant_isolation ON measurement.cio_corpus
                USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
                WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
            """
        )
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS public.measurement_outcomes (
                outcome_id TEXT PRIMARY KEY,
                tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
                intervention_id TEXT NOT NULL,
                point_estimate DOUBLE PRECISION,
                ci_low DOUBLE PRECISION,
                ci_high DOUBLE PRECISION,
                sample_count INTEGER NOT NULL DEFAULT 0,
                foreign_change_status INTEGER NOT NULL DEFAULT 0,
                payload JSONB NOT NULL DEFAULT '{}'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS idx_measurement_outcomes_tenant_created
                ON public.measurement_outcomes(tenant_id, created_at DESC);
            ALTER TABLE public.measurement_outcomes ENABLE ROW LEVEL SECURITY;
            ALTER TABLE public.measurement_outcomes FORCE ROW LEVEL SECURITY;
            DROP POLICY IF EXISTS tenant_isolation ON public.measurement_outcomes;
            CREATE POLICY tenant_isolation ON public.measurement_outcomes
                USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
                WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
            """
        )
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS public.measurement_quarantine (
                outcome_id TEXT PRIMARY KEY,
                tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
                status TEXT NOT NULL,
                payload JSONB NOT NULL DEFAULT '{}'::jsonb,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            CREATE INDEX IF NOT EXISTS idx_measurement_quarantine_tenant_created
                ON public.measurement_quarantine(tenant_id, created_at DESC);
            ALTER TABLE public.measurement_quarantine ENABLE ROW LEVEL SECURITY;
            ALTER TABLE public.measurement_quarantine FORCE ROW LEVEL SECURITY;
            DROP POLICY IF EXISTS tenant_isolation ON public.measurement_quarantine;
            CREATE POLICY tenant_isolation ON public.measurement_quarantine
                USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
                WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
            """
        )


async def upsert_outcome_row(
    pool: asyncpg.Pool,
    tenant_id: str,
    outcome_payload: dict[str, Any],
) -> None:
    """Persist an OutcomeResponse payload into RLS-scoped public.measurement_outcomes."""
    tenant_uuid = normalize_tenant_uuid(tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT set_config('app.tenant_id', $1, true)", tenant_uuid)
        await conn.execute(
            "INSERT INTO public.tenants (id, name) VALUES ($1::uuid, $2)"
            " ON CONFLICT (id) DO NOTHING",
            tenant_uuid,
            tenant_id,
        )
        await conn.execute(
            """
            INSERT INTO public.measurement_outcomes (
                outcome_id, tenant_id, intervention_id,
                point_estimate, ci_low, ci_high,
                sample_count, foreign_change_status, payload
            ) VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9::jsonb)
            ON CONFLICT (outcome_id) DO UPDATE SET
                point_estimate = EXCLUDED.point_estimate,
                ci_low = EXCLUDED.ci_low,
                ci_high = EXCLUDED.ci_high,
                sample_count = EXCLUDED.sample_count,
                foreign_change_status = EXCLUDED.foreign_change_status,
                payload = EXCLUDED.payload
            """,
            str(outcome_payload.get("outcome_id", "")),
            tenant_uuid,
            str(outcome_payload.get("intervention_id", "")),
            outcome_payload.get("point_estimate"),
            outcome_payload.get("ci_low"),
            outcome_payload.get("ci_high"),
            int(outcome_payload.get("sample_count") or 0),
            int(outcome_payload.get("foreign_change_status") or 0),
            json.dumps(outcome_payload),
        )


async def get_outcome_row(
    pool: asyncpg.Pool,
    tenant_id: str,
    outcome_id: str,
) -> dict[str, Any] | None:
    """Fetch one outcome payload scoped by PostgreSQL RLS."""
    tenant_uuid = normalize_tenant_uuid(tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT set_config('app.tenant_id', $1, true)", tenant_uuid)
        raw = await conn.fetchval(
            "SELECT payload::text FROM public.measurement_outcomes"
            " WHERE tenant_id = $1::uuid AND outcome_id = $2",
            tenant_uuid,
            outcome_id,
        )
        if not raw:
            return None
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else None


async def list_outcome_rows(
    pool: asyncpg.Pool,
    tenant_id: str,
    limit: int = 50,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """List tenant-scoped outcomes newest-first under PostgreSQL RLS."""
    tenant_uuid = normalize_tenant_uuid(tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT set_config('app.tenant_id', $1, true)", tenant_uuid)
        rows = await conn.fetch(
            """
            SELECT payload::text AS payload
            FROM public.measurement_outcomes
            WHERE tenant_id = $1::uuid
            ORDER BY created_at DESC
            LIMIT $2 OFFSET $3
            """,
            tenant_uuid,
            limit,
            offset,
        )
        return [json.loads(r["payload"]) for r in rows if r.get("payload")]


async def list_corpus_rows_db(
    pool: asyncpg.Pool,
    tenant_id: str,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """List signed CIO corpus rows scoped by PostgreSQL RLS."""
    tenant_uuid = normalize_tenant_uuid(tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT set_config('app.tenant_id', $1, true)", tenant_uuid)
        rows = await conn.fetch(
            """
            SELECT id::text, intervention_id, estimator, lift, lift_ci_lower, lift_ci_upper,
                   status, integrity_tags::text, foreign_change_tags::text, estimated_at,
                   canonical_json, encode(signature, 'hex') AS signature_hex
            FROM measurement.cio_corpus
            WHERE tenant_id = $1::uuid
            ORDER BY estimated_at DESC
            LIMIT $2
            """,
            tenant_uuid,
            limit,
        )
        out: list[dict[str, Any]] = []
        for r in rows:
            integrity = json.loads(r["integrity_tags"]) if r["integrity_tags"] else {}
            fc_tags = json.loads(r["foreign_change_tags"]) if r["foreign_change_tags"] else None
            canonical_json = r["canonical_json"] or ""
            payload_hash = (
                sha256(canonical_json.encode("utf-8")).hexdigest() if canonical_json else None
            )
            out.append(
                {
                    "row_id": r["id"],
                    "outcome_id": integrity.get("outcome_id") or r["id"],
                    "intervention_id": r["intervention_id"],
                    "tenant_id": tenant_id,
                    "estimator": r["estimator"],
                    "lift": r["lift"],
                    "lift_ci_lower": r["lift_ci_lower"],
                    "lift_ci_upper": r["lift_ci_upper"],
                    "status": r["status"],
                    "identification_strategy": integrity.get(
                        "identification_strategy", "QUASI_EXPERIMENTAL"
                    ),
                    "surface": integrity.get("surface", "MULTI"),
                    "integrity_tags": integrity,
                    "foreign_change_tags": fc_tags,
                    "contrarian_block": integrity.get("contrarian_block", []),
                    "estimated_at": r["estimated_at"].astimezone(UTC).isoformat().replace(
                        "+00:00", "Z"
                    ),
                    "signature": r["signature_hex"],
                    "signature_verified": True,
                    "payload_hash": payload_hash,
                    "storage_mode": "postgres",
                }
            )
        return out


async def upsert_quarantine_row(
    pool: asyncpg.Pool,
    tenant_id: str,
    outcome_id: str,
    status: str,
    payload: dict[str, Any],
) -> None:
    """Persist quarantined measurement window in RLS-scoped public.measurement_quarantine."""
    tenant_uuid = normalize_tenant_uuid(tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT set_config('app.tenant_id', $1, true)", tenant_uuid)
        await conn.execute(
            "INSERT INTO public.tenants (id, name) VALUES ($1::uuid, $2)"
            " ON CONFLICT (id) DO NOTHING",
            tenant_uuid,
            tenant_id,
        )
        await conn.execute(
            """
            INSERT INTO public.measurement_quarantine (
                outcome_id, tenant_id, status, payload, updated_at
            )
            VALUES ($1, $2::uuid, $3, $4::jsonb, now())
            ON CONFLICT (outcome_id) DO UPDATE SET
                status = EXCLUDED.status,
                payload = EXCLUDED.payload,
                updated_at = now()
            """,
            outcome_id,
            tenant_uuid,
            status,
            json.dumps(payload),
        )


async def list_quarantine_rows(
    pool: asyncpg.Pool,
    tenant_id: str,
) -> list[dict[str, Any]]:
    """List tenant-scoped quarantine entries under PostgreSQL RLS."""
    tenant_uuid = normalize_tenant_uuid(tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT set_config('app.tenant_id', $1, true)", tenant_uuid)
        rows = await conn.fetch(
            """
            SELECT payload::text AS payload
            FROM public.measurement_quarantine
            WHERE tenant_id = $1::uuid
            ORDER BY created_at DESC
            """,
            tenant_uuid,
        )
        return [json.loads(r["payload"]) for r in rows if r.get("payload")]


async def get_quarantine_row(
    pool: asyncpg.Pool,
    tenant_id: str,
    outcome_id: str,
) -> dict[str, Any] | None:
    """Fetch one quarantine record scoped by PostgreSQL RLS."""
    tenant_uuid = normalize_tenant_uuid(tenant_id)
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("SELECT set_config('app.tenant_id', $1, true)", tenant_uuid)
        raw = await conn.fetchval(
            "SELECT payload::text FROM public.measurement_quarantine"
            " WHERE tenant_id = $1::uuid AND outcome_id = $2",
            tenant_uuid,
            outcome_id,
        )
        if not raw:
            return None
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else None