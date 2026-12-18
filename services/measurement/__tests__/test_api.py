"""Tests for Measurement Service API — M4-thin."""

import pandas as pd
import pytest
from fastapi.testclient import TestClient

# This test requires the app to be importable
# Skip if dependencies not available
try:
    from engenox.measurement.config.settings import get_settings
    from engenox.measurement.main import app

    APP_AVAILABLE = True
except ImportError:
    APP_AVAILABLE = False


@pytest.mark.skipif(not APP_AVAILABLE, reason="Measurement app not available")
class TestMeasurementAPI:
    """Integration tests for Measurement Service API endpoints."""

    def setup_method(self):
        self.client = TestClient(app)
        self.headers = {
            "X-Tenant-ID": "tenant-test",
            "Idempotency-Key": "test-key-1",
        }

    def test_health_endpoint(self):
        """Health check endpoint returns OK."""
        response = self.client.get("/v1/health", headers=self.headers)
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "healthy"
        assert data["service"] == "measurement"

    def test_scm_estimate_endpoint(self):
        """SCM estimation endpoint accepts valid request."""
        # Create simple synthetic data
        dates = [d.isoformat() for d in pd.date_range("2024-01-01", periods=20, freq="D")]
        treated_series = [{"timestamp": d, "value": 100 + i} for i, d in enumerate(dates)]
        control_panel = {
            "c1": [{"timestamp": d, "value": 95 + i} for i, d in enumerate(dates)],
            "c2": [{"timestamp": d, "value": 105 + i} for i, d in enumerate(dates)],
        }

        response = self.client.post(
            "/v1/estimate/scm",
            json={
                "treated_series": treated_series,
                "control_panel": control_panel,
                "treatment_start_index": 10,
            },
            headers=self.headers,
        )

        assert response.status_code == 200
        data = response.json()
        assert "status" in data
        assert data["status"] in ("ok", "fallback")

    def test_dml_estimate_endpoint(self):
        """DML estimation endpoint accepts valid request."""
        import numpy as np
        n = 100
        x = np.random.randn(n, 3).tolist()
        d = np.random.randint(0, 2, n).tolist()
        y = (1.5 * np.array(d) + np.random.randn(n)).tolist()

        response = self.client.post(
            "/v1/estimate/dml",
            json={
                "outcome": y,
                "treatment": d,
                "covariates": x,
                "n_folds": 3,
            },
            headers=self.headers,
        )

        assert response.status_code == 200
        data = response.json()
        assert "status" in data
        assert data["status"] in ("ok", "fallback")

    def test_foreign_change_detection_endpoint(self):
        """Foreign change detection endpoint works."""
        import numpy as np
        dates = [d.isoformat() for d in pd.date_range("2024-01-01", periods=30, freq="D")]
        series = [{"timestamp": d, "value": 100 + np.random.normal(0, 1)} for d in dates]

        response = self.client.post(
            "/v1/detect/foreign-change",
            json={"series": series},
            headers=self.headers,
        )

        assert response.status_code == 200
        data = response.json()
        assert "combined_signal" in data
        assert data["combined_signal"] in ("CLEAR", "WARNING", "ALERT")

    def test_conformal_calibration_endpoint(self):
        """Conformal calibration endpoint works."""
        response = self.client.post(
            "/v1/calibrate/conformal",
            json={
                "estimate": 10.0,
                "se": 0.5,
                "alpha": 0.1,
                "n_calibration": 0,
            },
            headers=self.headers,
        )

        assert response.status_code == 200
        data = response.json()
        assert "lower" in data
        assert "upper" in data
        assert data["method"] == "placeholder-se-corrected"

    def test_measurement_lifecycle_persists_tenant_outcomes(self):
        """Starting a measurement and recording baseline points persists per-tenant outcomes."""
        start_resp = self.client.post(
            "/v1/measurements/start",
            json={
                "intervention_id": "int-persist-1",
                "merge_commit_sha": "staged-abc12345",
                "idempotency_key": "start-persist-1",
            },
            headers={
                "X-Tenant-ID": "tenant-persist-a",
                "Idempotency-Key": "idem-start-persist-1",
            },
        )
        assert start_resp.status_code == 200
        outcome_id = start_resp.json()["outcome_id"]

        rec_resp = self.client.post(
            "/v1/measurements/record",
            json={
                "outcome_id": outcome_id,
                "surface_id": "CHATGPT",
                "value": 0.5,
                "idempotency_key": "rec-persist-1",
            },
            headers={
                "X-Tenant-ID": "tenant-persist-a",
                "Idempotency-Key": "idem-rec-persist-1",
            },
        )
        assert rec_resp.status_code == 200
        assert rec_resp.json()["recorded"] is True

        list_a = self.client.get(
            "/v1/measurements/outcomes",
            headers={"X-Tenant-ID": "tenant-persist-a"},
        )
        assert list_a.status_code == 200
        outcomes_a = list_a.json()["outcomes"]
        assert any(
            o["outcome_id"] == outcome_id
            and o["sample_count"] == 1
            and o["integrity_tags"]["baseline_citation_rate"] == 0.5
            and o["ci_low"] < 0.0 < o["ci_high"]
            for o in outcomes_a
        )

        # Tenant isolation: tenant-persist-b does not see tenant-persist-a outcomes
        list_b = self.client.get(
            "/v1/measurements/outcomes",
            headers={"X-Tenant-ID": "tenant-persist-b"},
        )
        assert list_b.status_code == 200
        assert all(o["outcome_id"] != outcome_id for o in list_b.json()["outcomes"])

        detail_a = self.client.get(
            f"/v1/measurements/outcome/{outcome_id}",
            headers={"X-Tenant-ID": "tenant-persist-a"},
        )
        assert detail_a.status_code == 200
        assert detail_a.json()["sample_count"] == 1


if __name__ == "__main__":
    pytest.main([__file__, "-v"])