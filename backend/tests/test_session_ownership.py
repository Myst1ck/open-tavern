"""Account isolation for every session and paid-generation route."""

import pytest
from fastapi.testclient import TestClient

from open_tavern.api import runtime
from open_tavern.api.main import create_app
from open_tavern.api.runtime import get_storage
from open_tavern.storage import Storage


@pytest.fixture
def context():
    store = Storage(":memory:")
    store.init()
    app = create_app()
    app.dependency_overrides[get_storage] = lambda: store
    client = TestClient(app)
    alice = client.post("/auth/register", json={"username": "alice", "password": "password1"}).json()
    bob = client.post("/auth/register", json={"username": "bobby", "password": "password1"}).json()
    yield store, client, {"Authorization": f"Bearer {alice['token']}"}, {"Authorization": f"Bearer {bob['token']}"}
    store.close()


SESSION_REQUESTS = [
    ("GET", "/sessions/{id}", None),
    ("GET", "/sessions/{id}/state", None),
    ("GET", "/sessions/{id}/messages", None),
    ("PATCH", "/sessions/{id}", {"title": "stolen"}),
    ("PUT", "/sessions/{id}/style", {}),
    ("DELETE", "/sessions/{id}", None),
    ("POST", "/sessions/{id}/character", {}),
    ("POST", "/sessions/{id}/character/class", {"class_concept": "mage"}),
    ("POST", "/sessions/{id}/character/refine", {}),
    ("POST", "/sessions/{id}/actions", {"action": "look"}),
    ("GET", "/sessions/{id}/characters/{id}/items", None),
    ("POST", "/sessions/{id}/characters/{id}/items", {"name": "sword"}),
    ("GET", "/sessions/{id}/characters/{id}/items/item", None),
    ("DELETE", "/sessions/{id}/characters/{id}/items/item", None),
    ("POST", "/sessions/{id}/characters/{id}/items/item/equip", None),
    ("POST", "/sessions/{id}/characters/{id}/items/item/unequip", None),
    ("POST", "/sessions/{id}/characters/{id}/items/item/use", None),
]


@pytest.mark.parametrize("method,path,body", SESSION_REQUESTS)
def test_session_routes_reject_anonymous_and_other_owner(context, method, path, body):
    store, client, alice, bob = context
    session = client.post("/sessions", headers=alice, json={"world_theme": "gothic"}).json()["session_id"]
    url = path.format(id=session)
    assert client.request(method, url, json=body).status_code == 401
    response = client.request(method, url, headers=bob, json=body)
    assert response.status_code == 404
    assert response.json()["detail"] == "session not found"
    assert store.session_exists(session)
    assert store.session_summary(session)["title"] == "gothic"


def test_owner_list_crud_and_legacy_isolation(context):
    store, client, alice, bob = context
    assert client.get("/health").status_code == 200
    assert client.get("/sessions").status_code == 401
    assert client.post("/sessions", json={"world_theme": "x"}).status_code == 401
    legacy = store.create_session("legacy")
    mine = client.post("/sessions", headers=alice, json={"world_theme": "gothic"}).json()["session_id"]
    other = client.post("/sessions", headers=bob, json={"world_theme": "western"}).json()["session_id"]
    assert [row["id"] for row in client.get("/sessions", headers=alice).json()] == [mine]
    assert [row["id"] for row in client.get("/sessions", headers=bob).json()] == [other]
    assert client.get(f"/sessions/{legacy}", headers=alice).status_code == 404
    assert store.session_exists(legacy)
    assert client.patch(f"/sessions/{mine}", headers=alice, json={"title": "mine"}).status_code == 200
    assert client.get(f"/sessions/{mine}", headers=alice).json()["meta"]["title"] == "mine"
    assert client.delete(f"/sessions/{mine}", headers=alice).status_code == 204


@pytest.mark.parametrize("path,body", [("/world/generate", {"surprise": True}), ("/images/generate", {"prompt": "castle"})])
def test_paid_routes_auth_before_provider_validation(context, path, body):
    _, client, _, _ = context
    assert client.post(path, json=body).status_code == 401


def test_stream_foreign_owner_rejected_before_slot(context, monkeypatch):
    _, client, alice, bob = context
    session = client.post("/sessions", headers=alice, json={"world_theme": "gothic"}).json()["session_id"]

    class NoSlots:
        def acquire(self, *args, **kwargs):
            raise AssertionError("slot reserved before ownership check")

    monkeypatch.setattr(runtime, "_LLM_EXECUTOR_SLOTS", NoSlots())
    assert client.post(f"/sessions/{session}/actions", headers=bob, json={"action": "look"}).status_code == 404


def test_private_responses_are_never_cached(context):
    _, client, alice, bob = context
    session = client.post("/sessions", headers=alice, json={"world_theme": "gothic"})
    session_id = session.json()["session_id"]
    responses = [
        session,
        client.get("/sessions", headers=alice),
        client.get(f"/sessions/{session_id}", headers=alice),
        client.get(f"/sessions/{session_id}", headers=bob),
        client.get("/sessions"),
        client.get("/auth/me"),
        client.post("/auth/login", json={"username": "missing", "password": "wrong"}),
        client.get("/unknown-api"),
    ]
    for response in responses:
        assert "no-store" in response.headers.get("cache-control", "").lower()
    for path in ("/health", "/docs", "/openapi.json"):
        assert "no-store" not in client.get(path).headers.get("cache-control", "").lower()
