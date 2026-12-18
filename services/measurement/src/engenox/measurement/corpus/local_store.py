"""Local atomic JSON durability store for MeasurementService when DATABASE_URL is unavailable."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import uuid
from pathlib import Path
from typing import Any


def normalize_tenant_uuid(tenant_id: str) -> str:
    """Convert any tenant ID into a canonical Postgres UUID (UUIDv5 for dev labels)."""
    cleaned = tenant_id.strip()
    if not cleaned:
        return ""
    try:
        return str(uuid.UUID(cleaned))
    except ValueError:
        return str(uuid.uuid5(uuid.NAMESPACE_OID, f"engenox:tenant:{cleaned}"))


def resolve_local_store_path() -> Path | None:
    """Resolve disk path for local durability, disabled automatically under pytest or memory mode."""
    override = os.environ.get("ENGENOX_MEASUREMENT_DATA_FILE", "").strip()
    if override:
        if override.lower() in {"memory", "off"}:
            return None
        return Path(override)
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return None
    return Path(tempfile.gettempdir()) / "engenox-measurement-store.json"


class MeasurementLocalStore:
    """Thread-safe atomic JSON durability store for outcomes, corpus rows, and quarantine items."""

    def __init__(self, persist_path: Path | None = None) -> None:
        self._path = persist_path
        self._lock = threading.Lock()

    def load(
        self,
    ) -> tuple[
        dict[str, dict[str, dict[str, Any]]],
        dict[str, list[dict[str, Any]]],
        dict[str, dict[str, dict[str, Any]]],
    ]:
        if self._path is None or not self._path.exists():
            return {}, {}, {}
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}, {}, {}
        if not isinstance(raw, dict):
            return {}, {}, {}
        outcomes = raw.get("outcomes") if isinstance(raw.get("outcomes"), dict) else {}
        corpus = raw.get("corpus_rows") if isinstance(raw.get("corpus_rows"), dict) else {}
        quarantine = raw.get("quarantine") if isinstance(raw.get("quarantine"), dict) else {}
        return outcomes, corpus, quarantine

    def save(
        self,
        *,
        outcomes: dict[str, dict[str, Any]],
        corpus_rows: dict[str, list[dict[str, Any]]],
        quarantine: dict[str, dict[str, dict[str, Any]]],
    ) -> None:
        if self._path is None:
            return
        serialized_outcomes: dict[str, dict[str, Any]] = {}
        for tid, by_id in outcomes.items():
            serialized_outcomes[tid] = {
                oid: val.model_dump() if hasattr(val, "model_dump") else dict(val)
                for oid, val in by_id.items()
            }
        payload = {
            "outcomes": serialized_outcomes,
            "corpus_rows": corpus_rows,
            "quarantine": quarantine,
        }
        with self._lock:
            try:
                self._path.parent.mkdir(parents=True, exist_ok=True)
                tmp = self._path.with_suffix(f".tmp.{os.getpid()}")
                tmp.write_text(json.dumps(payload, indent=2), encoding="utf-8")
                tmp.replace(self._path)
            except OSError:
                pass
