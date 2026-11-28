"""Opt-in network tests: reuse the Deno-compat e2e fixtures from test/e2e_deno/conftest.py."""

import importlib.util
import sys
from pathlib import Path

E2E_DENO = Path(__file__).resolve().parent.parent / "e2e_deno"
sys.path.insert(0, str(E2E_DENO))
_spec = importlib.util.spec_from_file_location("denoc_e2e_conftest", E2E_DENO / "conftest.py")
support = importlib.util.module_from_spec(_spec)
sys.modules["denoc_e2e_conftest"] = support
_spec.loader.exec_module(support)

# Fixtures re-exported for pytest's discovery in this directory.
oracle = support.oracle
data_dir = support.data_dir
