"""Measurement Service API — M4-thin.

FastAPI service exposing SCM, DML, foreign change detection, and
signed corpus write endpoints. Per ADR-0007: thin signal (estimators)
with WORM provenance from day one.

References: 11 §3 (measurement seam), 13 §4 (corpus), 15 §3 (WORM),
26 §4 (foreign-change detector ships with loop), CLAUDE.md §8 (tenant from JWT,
IdempotencyKey required on mutations).
"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from engenox.measurement.api.routes import (
    clear_local_caches_for_postgres,
)
from engenox.measurement.api.routes import (
    router as api_router,
)
from engenox.measurement.corpus.writer import (
    close_db_pool,
    get_active_db_pool,
    init_optional_db_pool,
    initialize_schema,
)

# ---- Lifespan -


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    pool = await init_optional_db_pool()
    if pool is not None:
        await initialize_schema(pool)
        clear_local_caches_for_postgres()
    try:
        yield
    finally:
        await close_db_pool()


# ---- App ----

app = FastAPI(
    title="Engenox Measurement Service",
    description="M4-thin: SCM + DML + Foreign Change Detection + Signed CIO Corpus",
    version="0.1.0",
    lifespan=lifespan,
)

app.include_router(api_router)


@app.get("/health")
async def root_health() -> dict[str, object]:
    return {
        "status": "ok",
        "service": "measurement",
        "storage": "postgres" if get_active_db_pool() is not None else "local-disk",
        "estimators": ["scm", "dml", "split-conformal", "ewma-cusum"],
        "ed25519_ready": True,
    }


@app.get("/ready")
async def root_ready() -> dict[str, str]:
    return {"status": "ok", "service": "measurement"}


if __name__ == "__main__":
    import uvicorn

    from engenox.measurement.config.settings import get_settings

    uvicorn.run(app, host="0.0.0.0", port=get_settings().service_port)