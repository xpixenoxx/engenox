"""Tests for Measurement Service API Routes — M4-thin.

Cites: 25 §3 M4, 13 §4 (corpus API), 26 §4 (candor endpoints).
"""

from fastapi.testclient import TestClient

from engenox.measurement.api.main import app

# Test headers for F1 (tenant from header) and F2 (idempotency key)
TEST_HEADERS = {
    "x-tenant-id": "test-tenant",
    "idempotency-key": "test-idem-key-123",
}


class TestHealthEndpoint:
    """Tests for /v1/health endpoint."""

    def test_health_returns_ok(self) -> None:
        """Health endpoint returns healthy status."""
        with TestClient(app) as client:
            response = client.get("/v1/health")

        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "healthy"
        assert data["service"] == "measurement"
        assert "service_version" in data

    def test_root_health_and_ready_return_ok(self) -> None:
        """Root /health and /ready endpoints return 200 for K8s probes."""
        with TestClient(app) as client:
            h = client.get("/health")
            r = client.get("/ready")

        assert h.status_code == 200
        assert h.json()["status"] == "ok"
        assert r.status_code == 200
        assert r.json()["status"] == "ok"

    def test_start_measurement_wire_contract(self) -> None:
        """POST /v1/measurements/start accepts X-Tenant-ID, Idempotency-Key, and snake_case body."""
        with TestClient(app) as client:
            response = client.post(
                "/v1/measurements/start",
                json={
                    "intervention_id": "int-wire-1",
                    "merge_commit_sha": "abc123",
                    "idempotency_key": "wire-start-1",
                },
                headers={
                    "X-Tenant-ID": "11111111-1111-1111-1111-111111111111",
                    "Idempotency-Key": "wire-start-1",
                },
            )

        assert response.status_code == 200
        data = response.json()
        assert "outcome_id" in data
        assert "treatment_time" in data


class TestSCMEstimation:
    """Tests for POST /v1/estimate/scm."""

    def test_scm_basic_request(self) -> None:
        """Basic SCM request returns structured response."""
        request = {
            "treated_series": [
                {"timestamp": "2026-01-01T00:00:00Z", "value": 100.0},
                {"timestamp": "2026-01-02T00:00:00Z", "value": 101.0},
                {"timestamp": "2026-01-03T00:00:00Z", "value": 102.0},
                {"timestamp": "2026-01-04T00:00:00Z", "value": 103.0},
                {"timestamp": "2026-01-05T00:00:00Z", "value": 104.0},
                {"timestamp": "2026-01-06T00:00:00Z", "value": 105.0},
                {"timestamp": "2026-01-07T00:00:00Z", "value": 106.0},
                {"timestamp": "2026-01-08T00:00:00Z", "value": 107.0},
                {"timestamp": "2026-01-09T00:00:00Z", "value": 108.0},
                {"timestamp": "2026-01-10T00:00:00Z", "value": 109.0},
                {"timestamp": "2026-01-11T00:00:00Z", "value": 110.0},
            ],
            "control_panel": {
                "ctrl_a": [
                    {"timestamp": "2026-01-01T00:00:00Z", "value": 99.0},
                    {"timestamp": "2026-01-02T00:00:00Z", "value": 99.5},
                    {"timestamp": "2026-01-03T00:00:00Z", "value": 100.0},
                    {"timestamp": "2026-01-04T00:00:00Z", "value": 100.5},
                    {"timestamp": "2026-01-05T00:00:00Z", "value": 101.0},
                    {"timestamp": "2026-01-06T00:00:00Z", "value": 101.5},
                    {"timestamp": "2026-01-07T00:00:00Z", "value": 102.0},
                    {"timestamp": "2026-01-08T00:00:00Z", "value": 102.5},
                    {"timestamp": "2026-01-09T00:00:00Z", "value": 103.0},
                    {"timestamp": "2026-01-10T00:00:00Z", "value": 103.5},
                    {"timestamp": "2026-01-11T00:00:00Z", "value": 104.0},
                ],
            },
            "treatment_start_index": 8,
        }

        with TestClient(app) as client:
            response = client.post("/v1/estimate/scm", json=request, headers=TEST_HEADERS)

        assert response.status_code == 200
        data = response.json()
        assert "status" in data
        assert data["status"] in ("ok", "fallback", "infeasible")

    def test_scm_validate_inputs(self) -> None:
        """Invalid SCM request returns 422."""
        request = {
            "treated_series": [],  # Empty
            "control_panel": {},
            "treatment_start_index": 0,
        }

        with TestClient(app) as client:
            response = client.post("/v1/estimate/scm", json=request, headers=TEST_HEADERS)

        # Should fail validation
        assert response.status_code == 422


class TestDMLEstimation:
    """Tests for POST /v1/estimate/dml."""

    def test_dml_basic_request(self) -> None:
        """Basic DML request returns structured response."""
        request = {
            "outcome": [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0],
            "treatment": [0, 1, 0, 1, 0, 1, 0, 1, 0, 1],
            "covariates": [
                [1.0, 2.0],
                [1.5, 2.5],
                [2.0, 3.0],
                [2.5, 3.5],
                [3.0, 4.0],
                [3.5, 4.5],
                [4.0, 5.0],
                [4.5, 5.5],
                [5.0, 6.0],
                [5.5, 6.5],
            ],
        }

        with TestClient(app) as client:
            response = client.post("/v1/estimate/dml", json=request, headers=TEST_HEADERS)

        assert response.status_code == 200
        data = response.json()
        assert "status" in data
        assert data["status"] in ("ok", "fallback")

    def test_dml_validate_binary_treatment(self) -> None:
        """Non-binary treatment rejected."""
        request = {
            "outcome": [1.0, 2.0],
            "treatment": [0, 2],  # Invalid
            "covariates": [[1.0], [2.0]],
        }

        with TestClient(app) as client:
            response = client.post("/v1/estimate/dml", json=request, headers=TEST_HEADERS)

        assert response.status_code == 422


class TestForeignChangeDetection:
    """Tests for POST /v1/detect/foreign-change."""

    def test_detection_basic(self) -> None:
        """Basic foreign change detection works."""
        request = {
            "series": [
                {"timestamp": f"2026-01-{i:02d}T00:00:00Z", "value": 100.0}
                for i in range(1, 21)
            ]
        }

        with TestClient(app) as client:
            response = client.post("/v1/detect/foreign-change", json=request, headers=TEST_HEADERS)

        assert response.status_code == 200
        data = response.json()
        assert "ewma" in data
        assert "cusum" in data
        assert "combined_signal" in data


class TestConformalCalibration:
    """Tests for POST /v1/calibrate/conformal."""

    def test_conformal_basic(self) -> None:
        """Basic conformal calibration works."""
        request = {"estimate": 5.0, "se": 1.0, "alpha": 0.1, "n_calibration": 30}

        with TestClient(app) as client:
            response = client.post("/v1/calibrate/conformal", json=request, headers=TEST_HEADERS)

        assert response.status_code == 200
        data = response.json()
        assert "lower" in data
        assert "upper" in data
        assert data["lower"] < 5.0 < data["upper"]
        # F4 fix: candor_floor present
        assert "candor_floor" in data
        assert data["candor_floor"] == "alpha_carried_through_CI_present_never_zero_width_MVP"


class TestCorpusWrite:
    """Tests for POST /v1/corpus/write."""

    def test_write_requires_signing_key(self) -> None:
        """Corpus write fails without signing key configured."""
        request = {
            "intervention_id": "test-int",
            "estimator": "scm",
            "lift": 0.05,
            "lift_ci_lower": 0.02,
            "lift_ci_upper": 0.08,
            "status": "ok",
            "integrity_tags": {"estimator": "scm"},
        }

        headers = {**TEST_HEADERS, "idempotency-key": "test-idem-requires-key"}
        with TestClient(app) as client:
            response = client.post("/v1/corpus/write", json=request, headers=headers)

        # Returns 503 when signing key not configured
        assert response.status_code == 503
        assert "Signing key not configured" in response.json()["detail"]

    def test_write_with_foreign_change_tags(self) -> None:
        """Corpus write accepts foreign change tags."""
        request = {
            "intervention_id": "test-int",
            "estimator": "dml",
            "lift": 0.03,
            "lift_ci_lower": 0.01,
            "lift_ci_upper": 0.05,
            "status": "ok",
            "integrity_tags": {"estimator": "dml"},
            "foreign_change_tags": {"foreign_change_detected": True, "change_type": "ewma"},
        }

        headers = {**TEST_HEADERS, "idempotency-key": "test-idem-foreign-change-tags"}
        with TestClient(app) as client:
            response = client.post("/v1/corpus/write", json=request, headers=headers)

        # Still 503 (no key), but accepted foreign_change_tags
        assert response.status_code == 503


class TestMeasurementLifecycle:
    """Tests for measurement lifecycle endpoints."""

    def test_start_measurement(self) -> None:
        """Start measurement returns outcome ID."""
        request = {
            "intervention_id": "int-1",
            "merge_commit_sha": "abc123",
            "idempotency_key": "idem-1",
        }

        with TestClient(app) as client:
            response = client.post("/v1/measurements/start", json=request, headers=TEST_HEADERS)

        assert response.status_code == 200
        data = response.json()
        assert "outcome_id" in data
        assert "treatment_time" in data
        assert "test-tenant" in data["outcome_id"]
        assert "int-1" in data["outcome_id"]

    def test_record_measurement(self) -> None:
        """Record measurement acknowledges receipt."""
        request = {
            "outcome_id": "test-outcome",
            "surface_id": "CHATGPT",
            "value": 150.0,
            "idempotency_key": "idem-record",
        }

        with TestClient(app) as client:
            response = client.post("/v1/measurements/record", json=request, headers=TEST_HEADERS)

        assert response.status_code == 200
        data = response.json()
        assert data["recorded"] is True

    def test_get_outcome_returns_placeholder(self) -> None:
        """Get outcome returns candid placeholder with microcopy."""
        with TestClient(app) as client:
            response = client.get(
                "/v1/measurements/outcome/test-outcome",
                headers={"x-tenant-id": "test-tenant"},
            )

        assert response.status_code == 200
        data = response.json()
        assert data["outcome_id"] == "test-outcome"
        assert data["conformal_coverage"]["candor_microcopy"] == (
            "preliminary — calibration in flight (M4-thin placeholder)"
        )

    def test_list_outcomes_empty(self) -> None:
        """List outcomes returns empty list for a fresh tenant with no outcomes."""
        with TestClient(app) as client:
            response = client.get(
                "/v1/measurements/outcomes",
                headers={"x-tenant-id": "test-tenant-empty"},
            )

        assert response.status_code == 200
        data = response.json()
        assert data["outcomes"] == []


class TestBatchCorpusWrite:
    """Tests for POST /v1/corpus/write-batch."""

    def test_batch_write_returns_count(self) -> None:
        """Batch write fails without signing key configured."""
        request = {
            "rows": [
                {
                    "intervention_id": f"int-{i}",
                    "estimator": "scm",
                    "lift": 0.05 * i,
                    "status": "ok",
                    "integrity_tags": {},
                }
                for i in range(3)
            ]
        }

        with TestClient(app) as client:
            response = client.post("/v1/corpus/write-batch", json=request, headers=TEST_HEADERS)

        # Returns 503 when signing key not configured (M4-thin)
        assert response.status_code == 503
        assert "Signing key not configured" in response.json()["detail"]

    def test_write_and_batch_with_temp_signing_key(self, tmp_path, monkeypatch) -> None:
        """Both /corpus/write (error tag -> fallback) and /corpus/write-batch sign cleanly."""
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

        pem = Ed25519PrivateKey.generate().private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ).decode()
        key_file = tmp_path / "signing.pem"
        key_file.write_text(pem)

        monkeypatch.setenv("SIGNING_KEY_PATH", str(key_file))
        from engenox.measurement.config.settings import get_settings

        get_settings.cache_clear()
        try:
            with TestClient(app) as client:
                write_res = client.post(
                    "/v1/corpus/write",
                    json={
                        "intervention_id": "int-err-tag",
                        "estimator": "scm",
                        "lift": 0.04,
                        "status": "ok",
                        "integrity_tags": {"error": "simulated_warning"},
                    },
                    headers={**TEST_HEADERS, "idempotency-key": "test-idem-signed-single"},
                )
                assert write_res.status_code == 200
                assert len(bytes.fromhex(write_res.json()["signature"])) == 64

                batch_res = client.post(
                    "/v1/corpus/write-batch",
                    json={
                        "rows": [
                            {
                                "intervention_id": f"batch-{i}",
                                "estimator": "scm",
                                "lift": 0.05 * i,
                                "status": "ok",
                                "integrity_tags": {"error": "warn"} if i == 1 else {},
                            }
                            for i in range(2)
                        ]
                    },
                    headers={**TEST_HEADERS, "idempotency-key": "test-idem-signed-batch"},
                )
                assert batch_res.status_code == 200
                assert batch_res.json()["written"] == 2
        finally:
            get_settings.cache_clear()


class TestPipelineAndQuarantineReview:
    """Tests for Step 4 SCM/DML/Conformal/EWMA-CUSUM pipeline, corpus, and quarantine review."""

    def _build_pipeline_payload(self, idem_key: str, foreign_shock: bool) -> dict:
        pre_dates = [f"2026-02-{i:02d}T00:00:00Z" for i in range(1, 11)]
        post_dates = [f"2026-02-{i:02d}T00:00:00Z" for i in range(11, 21)]

        treated_pre = [{"timestamp": d, "value": 0.40 + 0.01 * i} for i, d in enumerate(pre_dates)]
        treated_post = [
            {"timestamp": d, "value": 0.65 + 0.01 * i} for i, d in enumerate(post_dates)
        ]

        ctrl_a_pre = [{"timestamp": d, "value": 0.39 + 0.01 * i} for i, d in enumerate(pre_dates)]
        ctrl_a_post = [
            {"timestamp": d, "value": 0.49 + 0.005 * i} for i, d in enumerate(post_dates)
        ]
        ctrl_b_pre = [{"timestamp": d, "value": 0.41 + 0.01 * i} for i, d in enumerate(pre_dates)]
        ctrl_b_post = [
            {"timestamp": d, "value": 0.50 + 0.005 * i} for i, d in enumerate(post_dates)
        ]

        fc_series = []
        for i in range(20):
            ts = f"2026-02-{i + 1:02d}T00:00:00Z"
            if foreign_shock and i >= 15:
                val = 500.0 + (i - 15) * 80.0
            elif i == 0:
                val = 100.0
            else:
                val = 100.0 + (0.2 if i % 2 == 1 else -0.2)
            fc_series.append({"timestamp": ts, "value": val})

        return {
            "intervention_id": f"int-{idem_key}",
            "treated_pre_series": treated_pre,
            "control_pre_panel": {"donor_a": ctrl_a_pre, "donor_b": ctrl_b_pre},
            "treated_post_series": treated_post,
            "control_post_panel": {"donor_a": ctrl_a_post, "donor_b": ctrl_b_post},
            "treatment_start_index": 10,
            "dml_outcome": [0.40, 0.41, 0.42, 0.40, 0.43, 0.64, 0.66, 0.68, 0.70, 0.72, 0.41, 0.42],
            "dml_treatment": [0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 0, 0],
            "dml_covariates": [[float(i), float(i % 3)] for i in range(12)],
            "foreign_change_series": fc_series,
            "identification_strategy": "QUASI_EXPERIMENTAL",
            "surface": "CHATGPT",
            "idempotency_key": idem_key,
        }

    def test_clean_pipeline_signs_corpus_and_persists_outcome(self) -> None:
        headers = {
            "X-Tenant-ID": "tenant-pipeline-clean",
            "Idempotency-Key": "idem-clean-pipe-1",
        }
        with TestClient(app) as client:
            res = client.post(
                "/v1/measurements/pipeline",
                json=self._build_pipeline_payload("clean-1", foreign_shock=False),
                headers=headers,
            )
            assert res.status_code == 200
            body = res.json()
            assert body["scm_result"]["status"] == "ok"
            assert body["dml_result"]["status"] == "ok"
            assert body["quarantine_decision"]["allowed"] is True
            assert body["corpus_written"] is True
            assert body["signature_verified"] is True
            assert len(body["signature"]) == 128
            assert len(body["contrarian_block"]) >= 1

            corpus_res = client.get(
                "/v1/corpus/rows",
                headers={"X-Tenant-ID": "tenant-pipeline-clean"},
            )
            assert corpus_res.status_code == 200
            corpus_data = corpus_res.json()
            assert any(
                r["outcome_id"] == body["outcome_id"] and r["signature_verified"] is True
                for r in corpus_data["rows"]
            )

            outcomes_res = client.get(
                "/v1/measurements/outcomes",
                headers={"X-Tenant-ID": "tenant-pipeline-clean"},
            )
            assert outcomes_res.status_code == 200
            assert any(
                o["outcome_id"] == body["outcome_id"]
                and o["integrity_tags"]["status"] == "VERIFIED_SIGNED"
                for o in outcomes_res.json()["outcomes"]
            )

    def test_foreign_shock_quarantines_and_human_review_workflow(self) -> None:
        with TestClient(app) as client:
            shock_res_1 = client.post(
                "/v1/measurements/pipeline",
                json=self._build_pipeline_payload("shock-reject", foreign_shock=True),
                headers={
                    "X-Tenant-ID": "tenant-pipeline-shock",
                    "Idempotency-Key": "idem-shock-1",
                },
            )
            assert shock_res_1.status_code == 200
            b1 = shock_res_1.json()
            assert b1["quarantine_decision"]["status"] == "quarantined"
            assert b1["quarantine_decision"]["allowed"] is False
            assert b1["corpus_written"] is False

            shock_res_2 = client.post(
                "/v1/measurements/pipeline",
                json=self._build_pipeline_payload("shock-override", foreign_shock=True),
                headers={
                    "X-Tenant-ID": "tenant-pipeline-shock",
                    "Idempotency-Key": "idem-shock-2",
                },
            )
            assert shock_res_2.status_code == 200
            b2 = shock_res_2.json()
            assert b2["corpus_written"] is False

            # Reject first quarantined window -> stays out of corpus
            rej = client.post(
                f"/v1/corpus/quarantine/{b1['outcome_id']}/review",
                json={"override": False, "justification": "Confirmed ChatGPT model update"},
                headers={
                    "X-Tenant-ID": "tenant-pipeline-shock",
                    "Idempotency-Key": "idem-rej-1",
                },
            )
            assert rej.status_code == 200
            assert rej.json()["status"] == "rejected"
            assert rej.json()["corpus_written"] is False

            # Override second quarantined window -> signed and promoted to corpus
            ovr = client.post(
                f"/v1/corpus/quarantine/{b2['outcome_id']}/review",
                json={"override": True, "justification": "Isolated to brand schema release"},
                headers={
                    "X-Tenant-ID": "tenant-pipeline-shock",
                    "Idempotency-Key": "idem-ovr-2",
                },
            )
            assert ovr.status_code == 200
            ovr_body = ovr.json()
            assert ovr_body["status"] == "overridden"
            assert ovr_body["corpus_written"] is True
            assert ovr_body["corpus_row"]["signature_verified"] is True

            corpus_res = client.get(
                "/v1/corpus/rows",
                headers={"X-Tenant-ID": "tenant-pipeline-shock"},
            )
            assert corpus_res.status_code == 200
            row_ids = [r["outcome_id"] for r in corpus_res.json()["rows"]]
            assert b1["outcome_id"] not in row_ids
            assert b2["outcome_id"] in row_ids

    def test_record_measurement_detects_foreign_change_shock(self) -> None:
        with TestClient(app) as client:
            start = client.post(
                "/v1/measurements/start",
                json={
                    "intervention_id": "int-fc-rec",
                    "merge_commit_sha": "sha-fc",
                    "idempotency_key": "start-fc",
                },
                headers={
                    "X-Tenant-ID": "tenant-record-fc",
                    "Idempotency-Key": "idem-start-fc",
                },
            )
            assert start.status_code == 200
            oid = start.json()["outcome_id"]

            baseline_vals = [0.40, 0.41, 0.40, 0.41, 0.40, 0.41, 0.99, 0.99, 0.99]
            detected = False
            for idx, val in enumerate(baseline_vals):
                rec = client.post(
                    "/v1/measurements/record",
                    json={
                        "outcome_id": oid,
                        "surface_id": "GEMINI",
                        "value": val,
                        "idempotency_key": f"rec-fc-{idx}",
                    },
                    headers={
                        "X-Tenant-ID": "tenant-record-fc",
                        "Idempotency-Key": f"idem-rec-fc-{idx}",
                    },
                )
                assert rec.status_code == 200
                if rec.json()["foreign_change_detected"]:
                    detected = True
                    break
            assert detected is True


class TestRegretRollbackAndCorpusPrecedents:
    """Tests for automated regret-rollback saga and Panel 4 corpus precedents API."""

    def test_negative_lift_triggers_regret_rollback_and_signs_corpus_row(
        self, monkeypatch: object
    ) -> None:
        import uuid
        from typing import Any

        from engenox.measurement.api import routes

        tenant_id = f"tenant-regret-neg-{uuid.uuid4().hex[:8]}"
        idem_key = f"idem-regret-neg-{uuid.uuid4().hex[:8]}"
        calls: list[dict[str, Any]] = []

        async def fake_rollback(**kwargs: object) -> dict[str, Any]:
            calls.append(dict(kwargs))
            return {
                "triggered": True,
                "executed": True,
                "dial_demoted": True,
                "rollback_hash_applied": "sha256:rollback123",
                "rollback_pr_url": "https://github.com/acme/site/pull/99",
                "idempotency_key": kwargs["idempotency_key"],
            }

        monkeypatch.setattr(routes, "_trigger_action_regret_rollback", fake_rollback)  # type: ignore[attr-defined]

        # Pre-period stable (~0.50), post-period drops (-0.25) while controls stay flat (~0.50)
        timestamps = [f"2026-02-{day:02d}T00:00:00Z" for day in range(1, 13)]
        treated_pre = [
            {"timestamp": timestamps[i], "value": 0.50 + 0.005 * (i % 2)} for i in range(8)
        ]
        treated_post = [{"timestamp": timestamps[i], "value": 0.25} for i in range(8, 12)]
        ctrl_pre_a = [
            {"timestamp": timestamps[i], "value": 0.50 + 0.004 * (i % 2)} for i in range(8)
        ]
        ctrl_post_a = [{"timestamp": timestamps[i], "value": 0.50} for i in range(8, 12)]
        ctrl_pre_b = [{"timestamp": timestamps[i], "value": 0.51} for i in range(8)]
        ctrl_post_b = [{"timestamp": timestamps[i], "value": 0.51} for i in range(8, 12)]

        with TestClient(app) as client:
            resp = client.post(
                "/v1/measurements/pipeline",
                json={
                    "intervention_id": "prop-regret-1",
                    "treated_pre_series": treated_pre,
                    "control_pre_panel": {"ctrl_a": ctrl_pre_a, "ctrl_b": ctrl_pre_b},
                    "treated_post_series": treated_post,
                    "control_post_panel": {"ctrl_a": ctrl_post_a, "ctrl_b": ctrl_post_b},
                    "treatment_start_index": 8,
                    "dml_outcome": [0.25, 0.24, 0.50, 0.51, 0.25, 0.50],
                    "dml_treatment": [1, 1, 0, 0, 1, 0],
                    "dml_covariates": [
                        [0.5, 0.1],
                        [0.5, 0.2],
                        [0.5, 0.1],
                        [0.5, 0.2],
                        [0.5, 0.1],
                        [0.5, 0.2],
                    ],
                    "surface": "GEMINI",
                    "idempotency_key": idem_key,
                },
                headers={
                    "X-Tenant-ID": tenant_id,
                    "Idempotency-Key": idem_key,
                },
            )
            assert resp.status_code == 200
            data = resp.json()
            assert data["regret_detected"] is True
            assert data["regret_reason"] is not None
            assert data["corpus_written"] is True
            assert data["regret_rollback"]["executed"] is True
            assert len(calls) == 1

            # Verify signed corpus row carries regret=True and precedents reports small-N honestly
            prec = client.get(
                "/v1/corpus/precedents?surface=GEMINI",
                headers={"X-Tenant-ID": tenant_id},
            )
            assert prec.status_code == 200
            prec_data = prec.json()
            assert prec_data["prior_count"] == 1
            assert prec_data["is_small_n"] is True
            assert prec_data["regret_count"] == 1
            assert "1 comparable prior" in prec_data["small_n_disclosure"]
            assert prec_data["exemplars"][0]["regret"] is True

    def test_quarantined_window_never_triggers_regret_rollback(
        self, monkeypatch: object
    ) -> None:
        import uuid
        from typing import Any

        from engenox.measurement.api import routes

        tenant_id = f"tenant-quar-guard-{uuid.uuid4().hex[:8]}"
        idem_key = f"idem-quar-guard-{uuid.uuid4().hex[:8]}"
        calls: list[dict[str, Any]] = []

        async def fake_rollback(**kwargs: object) -> dict[str, Any]:
            calls.append(dict(kwargs))
            return {"triggered": True, "executed": True}

        monkeypatch.setattr(routes, "_trigger_action_regret_rollback", fake_rollback)  # type: ignore[attr-defined]

        timestamps = [f"2026-03-{day:02d}T00:00:00Z" for day in range(1, 13)]
        treated_pre = [{"timestamp": timestamps[i], "value": 0.50} for i in range(8)]
        treated_post = [{"timestamp": timestamps[i], "value": 0.20} for i in range(8, 12)]
        ctrl_pre_a = [{"timestamp": timestamps[i], "value": 0.50} for i in range(8)]
        ctrl_post_a = [{"timestamp": timestamps[i], "value": 0.50} for i in range(8, 12)]
        ctrl_pre_b = [{"timestamp": timestamps[i], "value": 0.50} for i in range(8)]
        ctrl_post_b = [{"timestamp": timestamps[i], "value": 0.50} for i in range(8, 12)]
        # Huge platform shock series causes EWMA/CUSUM quarantine
        fc_series = [{"timestamp": timestamps[i], "value": 0.50} for i in range(8)] + [
            {"timestamp": timestamps[i], "value": 0.99} for i in range(8, 12)
        ]

        with TestClient(app) as client:
            resp = client.post(
                "/v1/measurements/pipeline",
                json={
                    "intervention_id": "prop-quar-1",
                    "treated_pre_series": treated_pre,
                    "control_pre_panel": {"ctrl_a": ctrl_pre_a, "ctrl_b": ctrl_pre_b},
                    "treated_post_series": treated_post,
                    "control_post_panel": {"ctrl_a": ctrl_post_a, "ctrl_b": ctrl_post_b},
                    "treatment_start_index": 8,
                    "dml_outcome": [0.20, 0.21, 0.50, 0.50, 0.20, 0.50],
                    "dml_treatment": [1, 1, 0, 0, 1, 0],
                    "dml_covariates": [
                        [0.5, 0.1],
                        [0.5, 0.2],
                        [0.5, 0.1],
                        [0.5, 0.2],
                        [0.5, 0.1],
                        [0.5, 0.2],
                    ],
                    "foreign_change_series": fc_series,
                    "idempotency_key": idem_key,
                },
                headers={
                    "X-Tenant-ID": tenant_id,
                    "Idempotency-Key": idem_key,
                },
            )
            assert resp.status_code == 200
            data = resp.json()
            assert data["quarantine_decision"]["allowed"] is False
            assert data["regret_detected"] is False
            assert data["regret_rollback"] is None
            assert len(calls) == 0

            # Explicit regret-rollback endpoint also blocks quarantined outcome with 409
            blocked = client.post(
                "/v1/measurements/regret-rollback",
                json={"intervention_id": "prop-quar-1", "outcome_id": data["outcome_id"]},
                headers={
                    "X-Tenant-ID": tenant_id,
                    "Idempotency-Key": f"idem-rb-{uuid.uuid4().hex[:8]}",
                },
            )
            assert blocked.status_code == 409

    def test_corpus_precedents_zero_priors_candor_disclosure(self) -> None:
        with TestClient(app) as client:
            resp = client.get(
                "/v1/corpus/precedents",
                headers={"X-Tenant-ID": "tenant-no-priors"},
            )
            assert resp.status_code == 200
            data = resp.json()
            assert data["prior_count"] == 0
            assert data["is_small_n"] is True
            assert data["mean_lift"] is None
            assert "have not measured" in data["small_n_disclosure"]

    def test_pipeline_emits_scm_trajectory_and_isolates_drills_from_corpus(self) -> None:
        import uuid

        tenant_id = f"tenant-drill-{uuid.uuid4().hex[:8]}"
        idem_key = f"idem-drill-{uuid.uuid4().hex[:8]}"
        timestamps = [f"2026-03-{day:02d}T00:00:00Z" for day in range(1, 13)]
        treated_pre = [{"timestamp": timestamps[i], "value": 0.40 + 0.01 * i} for i in range(8)]
        treated_post = [
            {"timestamp": timestamps[i], "value": 0.65 + 0.01 * i} for i in range(8, 12)
        ]
        ctrl_pre_a = [{"timestamp": timestamps[i], "value": 0.39 + 0.01 * i} for i in range(8)]
        ctrl_post_a = [
            {"timestamp": timestamps[i], "value": 0.47 + 0.005 * i} for i in range(8, 12)
        ]
        ctrl_pre_b = [{"timestamp": timestamps[i], "value": 0.41 + 0.01 * i} for i in range(8)]
        ctrl_post_b = [
            {"timestamp": timestamps[i], "value": 0.49 + 0.005 * i} for i in range(8, 12)
        ]
        fc_series = [{"timestamp": timestamps[i], "value": 100.0} for i in range(12)]

        with TestClient(app) as client:
            resp = client.post(
                "/v1/measurements/pipeline",
                json={
                    "intervention_id": "drill-clean-1",
                    "treated_pre_series": treated_pre,
                    "control_pre_panel": {"ctrl_a": ctrl_pre_a, "ctrl_b": ctrl_pre_b},
                    "treated_post_series": treated_post,
                    "control_post_panel": {"ctrl_a": ctrl_post_a, "ctrl_b": ctrl_post_b},
                    "treatment_start_index": 8,
                    "dml_outcome": [0.4, 0.41, 0.42, 0.43, 0.44, 0.65, 0.66, 0.67, 0.68, 0.69],
                    "dml_treatment": [0, 0, 0, 0, 0, 1, 1, 1, 1, 1],
                    "dml_covariates": [[i, i % 2] for i in range(10)],
                    "foreign_change_series": fc_series,
                    "is_drill": True,
                    "brand_name": "Pixenox",
                    "idempotency_key": idem_key,
                },
                headers={
                    "X-Tenant-ID": tenant_id,
                    "Idempotency-Key": idem_key,
                },
            )
            assert resp.status_code == 200
            data = resp.json()
            assert data["scm_result"]["status"] == "ok"
            traj = data["scm_result"]["trajectory_series"]
            assert isinstance(traj, list) and len(traj) == 12
            assert traj[0]["is_post"] is False
            assert traj[8]["is_post"] is True
            assert data["corpus_written"] is False

            outcomes_resp = client.get(
                "/v1/measurements/outcomes",
                headers={"X-Tenant-ID": tenant_id},
            )
            assert outcomes_resp.status_code == 200
            out_row = outcomes_resp.json()["outcomes"][0]
            assert out_row["integrity_tags"]["is_drill"] is True
            assert out_row["integrity_tags"]["brand_name"] == "Pixenox"
            assert len(out_row["integrity_tags"]["scm_trajectory"]) == 12