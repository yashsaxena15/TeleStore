import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    """Every test gets its own settings and cache folder."""
    monkeypatch.setenv("TELESTORE_DRIVE_HOME", str(tmp_path / "home"))
    return tmp_path / "home"
