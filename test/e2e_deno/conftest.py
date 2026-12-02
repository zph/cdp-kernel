"""Fixtures for the Deno-compat e2e tests (design 9.4).

Two kernels per test (or per module): the Bun compat kernel, started through a
real `--as-deno` kernelspec installed into a temp JUPYTER_DATA_DIR, and the
oracle Deno's own `deno jupyter --kernel`. Both run in the same notebook
directory with the same environment. The real ~/Library/Jupyter is never read
for kernelspecs or written: the oracle binary is resolved once, with the host
environment, by scripts/deno-oracle.mjs.
"""

import json
import os
import shlex
import shutil
import subprocess
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

import pytest
from jupyter_client import KernelManager

from deno_harness import HANG_GUARD_S, Client, kill_pids, process_tree

ROOT = Path(__file__).resolve().parent.parent.parent
DATA_DIR_VAR = "JUPYTER_DATA_DIR"
JUPYTER_PATH_VAR = "JUPYTER_PATH"
CACHE_DIR_VAR = "CDPK_DENO_CACHE_DIR"
COMPAT_KERNEL = "deno"
HOOKS_KERNEL = "deno-hooks"
ORACLE_KERNEL = "deno-oracle"
PLAIN_BUN_KERNEL = "cdp-bun"
HOOKS_MODULE = ROOT / "test" / "deno-test-hooks.mjs"
HOOKS_FIXTURE_FILE = ".deno-test-hooks.json"
HOOKS_FLAG = "--deno-test-hooks"
CONN_PLACEHOLDER = "--conn"
FAKE_ORIGIN_HOST = "https://fx.test"
CASES_DIR = ROOT / "test" / "deno-diff" / "cases"
DIFF_HARNESS = ROOT / "test" / "deno-diff" / "harness.ts"
DIFF_UTIL = ROOT / "test" / "deno-diff" / "util.ts"
DENO_MEMBERS_MODULE = ROOT / "runtime" / "deno-members.mjs"
FIXTURE_SERVER = ROOT / "test" / "deno-fixture-server.ts"


def cli_command():
    override = os.environ.get("CDPK_E2E_CLI")
    return shlex.split(override) if override else ["node", str(ROOT / "src/main.ts")]


def oracle_binary():
    """The oracle Deno 2.1.10, found with the host environment. Fails (never skips)."""
    out = subprocess.run(["node", str(ROOT / "scripts/deno-oracle.mjs"), "--path"], capture_output=True, text=True)
    if out.returncode != 0:
        pytest.fail(f"oracle Deno unavailable: {out.stderr.strip()}", pytrace=False)
    return out.stdout.strip()


@pytest.fixture(scope="session")
def oracle():
    return oracle_binary()


def _write_spec(data_dir, name, spec):
    d = Path(data_dir) / "kernels" / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "kernel.json").write_text(json.dumps(spec, indent=2))


@pytest.fixture(scope="session")
def data_dir(oracle):
    """Temp JUPYTER_DATA_DIR holding: `deno` (ours, --as-deno), `deno-hooks`
    (the same with --deno-test-hooks), `deno-oracle` and `cdp-bun` (plain Bun)."""
    with tempfile.TemporaryDirectory(prefix="cdpk-denoc-") as d:
        env = {**os.environ, DATA_DIR_VAR: d}
        env.pop(JUPYTER_PATH_VAR, None)
        for args in (["install", "--runtime", "bun", "--as-deno"], ["install", "--runtime", "bun"]):
            subprocess.run(cli_command() + args, check=True, env=env, stdout=subprocess.DEVNULL)
        compat = json.loads((Path(d) / "kernels" / COMPAT_KERNEL / "kernel.json").read_text())
        argv = list(compat["argv"])
        at = argv.index(CONN_PLACEHOLDER)
        hooked = {**compat, "argv": argv[:at] + [HOOKS_FLAG, str(HOOKS_MODULE)] + argv[at:]}
        _write_spec(d, HOOKS_KERNEL, hooked)
        _write_spec(d, ORACLE_KERNEL, {
            "argv": [oracle, "jupyter", "--kernel", "--conn", "{connection_file}"],
            "display_name": "Deno oracle",
            "language": "typescript",
            "interrupt_mode": "message",
        })
        yield d


@dataclass
class Pair:
    compat: Client
    oracle: Client
    cwd: Path
    env: dict

    def both(self, code, **kwargs):
        return self.compat.run(code, **kwargs), self.oracle.run(code, **kwargs)


def _tree(km):
    pid = getattr(getattr(km.provisioner, "process", None), "pid", None)
    return process_tree(pid) if pid is not None else {}


@contextmanager
def started_kernel(name, data_dir, cwd, env):
    """Start kernel `name` in `cwd` with exactly `env`; kill what is left by pid."""
    previous = os.environ.get(DATA_DIR_VAR)
    os.environ[DATA_DIR_VAR] = data_dir
    km = KernelManager(kernel_name=name)
    kc = None
    client = None
    tree = {}
    try:
        km.start_kernel(cwd=str(cwd), env=env)
        kc = km.client()
        # No heartbeat channel: deno's REP heartbeat socket can panic ("not yet implemented") under repeated pings.
        kc.start_channels(hb=False)
        tree = _tree(km)
        kc.wait_for_ready(timeout=HANG_GUARD_S)
        tree.update(_tree(km))
        client = Client(km, kc)
        client.cwd = Path(cwd)
        yield client
    finally:
        tree.update(_tree(km))
        try:
            if client is not None:
                client.close()
            if kc is not None:
                kc.stop_channels()
            km.shutdown_kernel(now=True)
        finally:
            kill_pids(tree)
            if previous is None:
                os.environ.pop(DATA_DIR_VAR, None)
            else:
                os.environ[DATA_DIR_VAR] = previous


def base_env(data_dir, deno_dir, extra=None):
    env = {**os.environ, DATA_DIR_VAR: data_dir, "DENO_NO_UPDATE_CHECK": "1", "DENO_DIR": str(deno_dir),
           # The kernel's own remote-module cache must not outlive the test (design D6).
           CACHE_DIR_VAR: str(Path(deno_dir) / "cdpk-cache")}
    env.pop(JUPYTER_PATH_VAR, None)
    env.update(extra or {})
    return env


@contextmanager
def kernel_pair(data_dir, compat_name=COMPAT_KERNEL, extra_env=None, cwd=None):
    work = Path(tempfile.mkdtemp(prefix="cdpk-denoc-nb-"))
    nb = Path(cwd) if cwd else work / "nb"
    nb.mkdir(parents=True, exist_ok=True)
    env = base_env(data_dir, work / "deno-dir", extra_env)
    try:
        with started_kernel(compat_name, data_dir, nb, env) as compat, \
                started_kernel(ORACLE_KERNEL, data_dir, nb, env) as oracle_client:
            yield Pair(compat, oracle_client, nb, env)
    finally:
        shutil.rmtree(work, ignore_errors=True)


@contextmanager
def single_kernel(data_dir, name, extra_env=None, cwd=None, drop_env=(), deno_dir=None):
    work = Path(tempfile.mkdtemp(prefix="cdpk-denoc-one-"))
    nb = Path(cwd) if cwd else work / "nb"
    nb.mkdir(parents=True, exist_ok=True)
    env = base_env(data_dir, deno_dir or work / "deno-dir", extra_env)
    for key in drop_env:
        env.pop(key, None)
    try:
        with started_kernel(name, data_dir, nb, env) as client:
            client.env = env
            yield client
    finally:
        shutil.rmtree(work, ignore_errors=True)


@pytest.fixture(scope="module")
def pair(data_dir):
    with kernel_pair(data_dir) as p:
        yield p


def implemented_members():
    out = subprocess.run(
        ["node", "--input-type=module", "-e",
         f"import {{IMPLEMENTED_MEMBERS}} from {json.dumps(DENO_MEMBERS_MODULE.as_uri())};"
         "console.log(JSON.stringify(IMPLEMENTED_MEMBERS))"],
        check=True, capture_output=True, text=True).stdout
    return json.loads(out)


def eval_json(client, expr):
    """Value of a JS expression as parsed JSON, carried in a text/plain display
    bundle so each kernel's own quoting and colouring of results is irrelevant."""
    code = (f"await (async () => {{ const v = JSON.stringify(await ({expr})); "
            'return { [Symbol.for("Jupyter.display")]() { return { "text/plain": v ?? "null" }; } }; })();')
    run = client.run(code)
    results = run.of_type("execute_result")
    assert run.reply["status"] == "ok" and len(results) == 1, f"{expr!r} failed: {run.reply}"
    return json.loads(results[0].content["data"]["text/plain"])
