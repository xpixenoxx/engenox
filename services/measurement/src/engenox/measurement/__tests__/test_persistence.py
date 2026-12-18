"""Tests for PostgreSQL RLS transactions and local atomic JSON durability."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from engenox.measurement.corpus.local_store import (
    MeasurementLocalStore,
    normalize_tenant_uuid,
)
from engenox.measurement.corpus.writer import (
    create_signed_corpus_row,
    list_corpus_rows_db,
    list_outcome_rows,
    sign_corpus_row,
    upsert_outcome_row,
    upsert_quarantine_row,
    write_corpus_row,
)


class _FakeTx:
    async def __aenter__(self) -> "_FakeTx":
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None


class _FakeConn:
    def __init__(self) -> None:
        self.calls: list[tuple[str, tuple[Any, ...]]] = []

    def transaction(self) -> _FakeTx:
        return _FakeTx()

    async def execute(self, sql: str, *args: Any) -> str:
        self.calls.append((sql.strip(), args))
        return "OK"

    async def fetchval(self, sql: str, *args: Any) -> Any:
        self.calls.append((sql.strip(), args))
        return "00000000-0000-0000-0000-000000000999"

    async def fetch(self, sql: str, *args: Any) -> list[dict[str, Any]]:
        self.calls.append((sql.strip(), args))
        return []


class _FakeAcquire:
    def __init__(self, conn: _FakeConn) -> None:
        self._conn = conn

    async def __aenter__(self) -> _FakeConn:
        return self._conn

    async def __aexit__(self, *_args: object) -> None:
        return None


class _FakePool:
    def __init__(self) -> None:
        self.conn = _FakeConn()

    def acquire(self) -> _FakeAcquire:
        return _FakeAcquire(self.conn)


def test_normalize_tenant_uuid_parity_and_idempotence() -> None:
    real = "00000000-0000-0000-0000-000000000001"
    assert normalize_tenant_uuid(real) == real
    assert normalize_tenant_uuid("tenant-founder-1") == normalize_tenant_uuid("tenant-founder-1")
    assert normalize_tenant_uuid("tenant-founder-1") != normalize_tenant_uuid("tenant-founder-2")


@pytest.mark.asyncio
async def test_postgres_rls_set_config_executed_on_every_operation() -> None:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    pool = _FakePool()
    pem = (
        Ed25519PrivateKey.generate()
        .private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
        .decode()
    )
    signed = await create_signed_corpus_row(
        intervention_id="int-1",
        tenant_id="tenant-rls-1",
        estimator="scm+dml",
        lift=0.14,
        lift_ci_lower=0.05,
        lift_ci_upper=0.23,
        status="ok",
        integrity_tags={"identification_strategy": "RCT_ELIGIBLE"},
        signing_key_pem=pem,
    )

    row_id = await write_corpus_row(pool, signed)  # type: ignore[arg-type]
    assert row_id == "00000000-0000-0000-0000-000000000999"

    await upsert_outcome_row(
        pool,  # type: ignore[arg-type]
        "tenant-rls-1",
        {"outcome_id": "out-1", "intervention_id": "int-1", "point_estimate": 0.14},
    )
    await list_outcome_rows(pool, "tenant-rls-1")  # type: ignore[arg-type]
    await list_corpus_rows_db(pool, "tenant-rls-1")  # type: ignore[arg-type]
    await upsert_quarantine_row(
        pool,  # type: ignore[arg-type]
        "tenant-rls-1",
        "out-q-1",
        "quarantined",
        {"outcome_id": "out-q-1", "status": "quarantined"},
    )

    rls_calls = [c for c in pool.conn.calls if "set_config('app.tenant_id'" in c[0]]
    assert len(rls_calls) == 5
    expected_uuid = normalize_tenant_uuid("tenant-rls-1")
    assert all(call[1] == (expected_uuid,) for call in rls_calls)


def test_measurement_local_store_roundtrip(tmp_path: Path) -> None:
    store_path = tmp_path / "measurement-store.json"
    store1 = MeasurementLocalStore(store_path)
    store1.save(
        outcomes={
            "tenant-1": {
                "out-1": {
                    "outcome_id": "out-1",
                    "intervention_id": "int-1",
                    "point_estimate": 0.12,
                    "ci_low": 0.03,
                    "ci_high": 0.21,
                    "sample_count": 20,
                    "foreign_change_status": 0,
                    "integrity_tags": {"status": "VERIFIED_SIGNED"},
                    "conformal_coverage": {"alpha": 0.1},
                }
            }
        },
        corpus_rows={"tenant-1": [{"row_id": "cio-1", "lift": 0.12}]},
        quarantine={"tenant-1": {"out-q": {"outcome_id": "out-q", "status": "quarantined"}}},
    )

    store2 = MeasurementLocalStore(store_path)
    outcomes, corpus, quarantine = store2.load()
    assert outcomes["tenant-1"]["out-1"]["point_estimate"] == 0.12
    assert corpus["tenant-1"][0]["row_id"] == "cio-1"
    assert quarantine["tenant-1"]["out-q"]["status"] == "quarantined"
