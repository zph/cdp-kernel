import os
import shlex
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest
from jupyter_client import KernelManager

from harness import HANG_GUARD_S, Client, kill_pids, process_tree

ROOT = Path(__file__).resolve().parent.parent.parent
DATA_DIR_VAR = "JUPYTER_DATA_DIR"
KERNEL = "cdp-bun"
KERNEL_NOCKPT = "cdp-bun-nockpt"


def cli_command():
    override = os.environ.get("CDPK_E2E_CLI")
    return shlex.split(override) if override else ["node", str(ROOT / "src/main.ts")]


@pytest.fixture(scope="session")
def data_dir():
    previous = os.environ.get(DATA_DIR_VAR)
    with tempfile.TemporaryDirectory(prefix="cdpk-robust-") as d:
        env = {**os.environ, DATA_DIR_VAR: d}
        subprocess.run(cli_command() + ["install", "--runtime", "bun"], check=True, env=env, stdout=subprocess.DEVNULL)
        subprocess.run(cli_command() + ["install", "--runtime", "bun", "--no-checkpoints", "--name", KERNEL_NOCKPT],
                       check=True, env=env, stdout=subprocess.DEVNULL)
        os.environ[DATA_DIR_VAR] = d
        try:
            yield d
        finally:
            if previous is None:
                os.environ.pop(DATA_DIR_VAR, None)
            else:
                os.environ[DATA_DIR_VAR] = previous


def _tree(km):
    pid = getattr(getattr(km.provisioner, "process", None), "pid", None)
    return process_tree(pid) if pid is not None else {}


def _kernel(name, data_dir):
    cwd = tempfile.mkdtemp(prefix="cdpk-robust-cwd-")
    km = KernelManager(kernel_name=name)
    kc = None
    client = None
    tree = {}
    try:
        km.start_kernel(cwd=cwd)
        kc = km.client()
        kc.start_channels()
        tree = _tree(km)
        kc.wait_for_ready(timeout=HANG_GUARD_S)
        tree.update(_tree(km))
        client = Client(km, kc)
        client.cwd = Path(cwd)
        yield client
    finally:
        # Snapshots from startup and from now: the runtime is in them even if
        # the host died first. Identity is checked by start time before a kill.
        tree.update(_tree(km))
        try:
            if client is not None:
                client.close()
            if kc is not None:
                kc.stop_channels()
            km.shutdown_kernel(now=True)
        finally:
            kill_pids(tree)
            shutil.rmtree(cwd, ignore_errors=True)


@pytest.fixture
def kernel(data_dir):
    yield from _kernel(KERNEL, data_dir)


@pytest.fixture
def kernel_nockpt(data_dir):
    yield from _kernel(KERNEL_NOCKPT, data_dir)
