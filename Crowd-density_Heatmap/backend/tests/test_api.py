"""API smoke tests using httpx ASGI transport (no server, no GPU)."""

from __future__ import annotations

import httpx
import pytest

from app.core.config import get_settings
from app.main import create_app


@pytest.fixture
def client():
    app = create_app()
    transport = httpx.ASGITransport(app=app)
    return httpx.AsyncClient(transport=transport, base_url="http://test")


@pytest.mark.asyncio
async def test_health(client):
    prefix = get_settings().api_prefix
    async with client:
        resp = await client.get(f"{prefix}/health")
    assert resp.status_code == 200
    body = resp.json()
    # The test client skips startup, so storage has not been reconciled: degraded, but still 200
    # because REQUIRE_DATABASE is off by default.
    assert body["status"] == "degraded" and body["cameras_restored"] is False
    assert "device" in body
    assert body["cameras_active"] >= 0


@pytest.mark.asyncio
async def test_root(client):
    async with client:
        resp = await client.get("/")
    assert resp.status_code == 200
    assert "service" in resp.json()


@pytest.mark.asyncio
async def test_camera_list_empty(client):
    prefix = get_settings().api_prefix
    async with client:
        resp = await client.get(f"{prefix}/camera/list")
    assert resp.status_code == 200
    assert isinstance(resp.json(), list)


@pytest.mark.asyncio
async def test_current_analytics_404_when_unknown(client):
    prefix = get_settings().api_prefix
    async with client:
        resp = await client.get(f"{prefix}/analytics/current", params={"camera_id": "nope"})
    assert resp.status_code == 404


@pytest.mark.asyncio
async def test_location_is_scoped_timestamped_and_validated():
    import time

    from app.services.camera_service import get_camera_manager

    class Running:
        def get_optional(self, camera_id):
            return object() if camera_id == "cam-1" else None

    app = create_app()
    app.dependency_overrides[get_camera_manager] = Running
    client = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")
    now = time.time()
    unknown = await client.post(
        "/api/v1/location/update", json={"camera_id": "cam-9", "latitude": 1, "longitude": 1}
    )
    assert unknown.status_code == 404
    ok = await client.post(
        "/api/v1/location/update",
        json={"camera_id": "cam-1", "latitude": -37.72, "longitude": 145.05, "accuracy_m": 12, "captured_at": now},
    )
    assert ok.status_code == 200
    older = await client.post(
        "/api/v1/location/update",
        json={"camera_id": "cam-1", "latitude": 1, "longitude": 1, "captured_at": now - 30},
    )
    assert older.json()["status"] == "ignored_older"

    cur = await client.get("/api/v1/location/current", params={"camera_id": "cam-1"})
    assert cur.status_code == 200 and cur.json()["latitude"] == -37.72 and cur.json()["accuracy_m"] == 12
    assert (await client.get("/api/v1/location/current", params={"camera_id": "cam-2"})).status_code == 404

    bad = await client.post("/api/v1/location/update", json={"camera_id": "cam-1", "latitude": 95, "longitude": 0})
    assert bad.status_code == 422
    future = await client.post(
        "/api/v1/location/update",
        json={"camera_id": "cam-1", "latitude": 0, "longitude": 0, "captured_at": now + 3600},
    )
    assert future.status_code == 422
