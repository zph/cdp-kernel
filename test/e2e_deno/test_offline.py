"""DENOC-006, DENOC-021: a failed remote import is not remembered; a cached one needs no
network. The kernel runs with the test hooks that map https://fx.test to a local
fixture server that can fail every request."""

import json
import os
import subprocess

import nbformat

import pytest

from conftest import FAKE_ORIGIN_HOST, HOOKS_FIXTURE_FILE, HOOKS_KERNEL, ROOT, single_kernel
from fixture_server import FixtureServer

MODULE_URL = f"{FAKE_ORIGIN_HOST}/mod.ts"
DEP_URL = f"{FAKE_ORIGIN_HOST}/dep.ts"
FILES = {
    "/mod.ts": 'import { value } from "./dep.ts";\nexport default value + 1;\n',
    "/dep.ts": "export const value = 41;\n",
}
IMPORT_CELL = f'const m = await import("{MODULE_URL}");\nconsole.log(String(m.default));'


@pytest.fixture
def fixture_server():
    server = FixtureServer(FILES)
    try:
        yield server
    finally:
        server.close()


def notebook(tmp_path, server):
    nb = tmp_path / "nb"
    nb.mkdir()
    (nb / HOOKS_FIXTURE_FILE).write_text(json.dumps({"origin": server.origin}))
    return nb


def test_DENOC_006_failed_import_names_url_then_kernel_and_retry_work(data_dir, tmp_path, fixture_server):
    nb = notebook(tmp_path, fixture_server)
    fixture_server.fail_all(True)
    with single_kernel(data_dir, HOOKS_KERNEL, cwd=nb) as k:
        failed = k.run(IMPORT_CELL)
        assert failed.reply["status"] == "error"
        assert MODULE_URL in failed.reply["evalue"], failed.reply
        ok = k.run("1 + 1")
        assert ok.reply["status"] == "ok"
        assert ok.of_type("execute_result")[0].plain() == "2"
        fixture_server.fail_all(False)
        retried = k.run(IMPORT_CELL)
        assert retried.reply["status"] == "ok", retried.reply
        assert retried.stream_text() == "42\n"


def test_DENOC_006_cached_module_loads_with_the_server_down(data_dir, tmp_path, fixture_server):
    nb = notebook(tmp_path, fixture_server)
    deno_dir = tmp_path / "deno-dir"
    with single_kernel(data_dir, HOOKS_KERNEL, cwd=nb, deno_dir=deno_dir) as k:
        assert k.run(IMPORT_CELL).stream_text() == "42\n"
    fixture_server.fail_all(True)
    before = fixture_server.request_count()
    # A new kernel has no in-memory modules: only the on-disk cache can satisfy the import.
    with single_kernel(data_dir, HOOKS_KERNEL, cwd=nb, deno_dir=deno_dir) as k:
        run = k.run(IMPORT_CELL)
        assert run.reply["status"] == "ok", run.reply
        assert run.stream_text() == "42\n"
    assert fixture_server.request_count() == before, "a cached module caused network requests"


CHECKER = ROOT / "scripts" / "deno-corpus-check.mjs"
CHECK_HOOKS = ROOT / "test" / "deno-check-test-hooks.mjs"
BUN_FLAGS = ["--no-install", "--no-env-file", "--no-macros"]
HELPER_SOURCE = f'import value from "{MODULE_URL}";\nexport const helped = value + 1;\n'
CORPUS_CELLS = [
    f'import m from "{MODULE_URL}";\nconsole.log(String(m));',
    'import { helped } from "@lib/helper.ts";\nconsole.log(String(helped));',
]


def test_DENOC_021_prefetched_corpus_runs_offline(data_dir, tmp_path, fixture_server):
    corpus = notebook(tmp_path, fixture_server)
    (corpus / "deno.json").write_text(json.dumps({"imports": {"@lib/": "./lib/"}}))
    (corpus / "lib").mkdir()
    (corpus / "lib" / "helper.ts").write_text(HELPER_SOURCE)
    nb = nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell(src) for src in CORPUS_CELLS])
    nb.metadata["kernelspec"] = {"name": "deno", "display_name": "Deno", "language": "typescript"}
    nbformat.write(nb, str(corpus / "runbook.ipynb"))
    deno_dir = tmp_path / "deno-dir"
    cache = deno_dir / "cdpk-cache"
    env = {**os.environ, "CDPK_DENO_CACHE_DIR": str(cache), "DENO_DIR": str(deno_dir)}
    checked = subprocess.run(
        ["bun", *BUN_FLAGS, str(CHECKER), "--prefetch", "--test-hooks", str(CHECK_HOOKS), str(corpus)],
        cwd=corpus, env=env, capture_output=True, text=True)
    assert checked.returncode == 0, f"prefetch failed:\n{checked.stdout[-1500:]}\n{checked.stderr[-1500:]}"
    fixture_server.fail_all(True)
    before = fixture_server.request_count()
    with single_kernel(data_dir, HOOKS_KERNEL, cwd=corpus, deno_dir=deno_dir) as k:
        outputs = []
        for src in CORPUS_CELLS:
            run = k.run(src)
            assert run.reply["status"] == "ok", (src, run.reply)
            outputs.append(run.stream_text())
    assert outputs == ["42\n", "43\n"]
    assert fixture_server.request_count() == before, "the prefetched corpus caused network requests"
