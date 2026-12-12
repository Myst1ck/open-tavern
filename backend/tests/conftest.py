"""Shared pytest fixtures for open-tavern backend tests."""

import pytest

from open_tavern.api import guards
from open_tavern.storage import Storage


class OwnedStorage(Storage):
    """Storage for single-account route tests; every seeded session has an owner."""

    def init(self):
        super().init()
        if not hasattr(self, "test_owner_id"):
            account = self.create_account("testowner", "test-password")
            self.test_owner_id = account["id"]
            self.test_token = self.create_account_token(self.test_owner_id, 3600)

    def create_session(self, *args, owner_id=None, **kwargs):
        return super().create_session(*args, owner_id=owner_id or self.test_owner_id, **kwargs)


def authenticated_client(app, storage):
    from fastapi.testclient import TestClient

    client = TestClient(app)
    client.headers["Authorization"] = f"Bearer {storage.test_token}"
    return client


@pytest.fixture(autouse=True)
def _reset_rate_limiters():
    """Reset global rate limiters before each test so buckets never leak."""
    for limiter in (
        guards.action_limiter,
        guards.character_limiter,
        guards.create_limiter,
        guards.world_limiter,
        guards.image_limiter,
        guards.delete_limiter,
        guards.item_limiter,
        guards.read_limiter,
        guards.credential_limiter,
    ):
        limiter.reset()
    yield
