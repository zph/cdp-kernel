"""DENOC-001, DENOC-009, DENOC-015: a notebook that names the `deno` kernelspec
opens on the Bun compat kernel installed by `install --runtime bun --as-deno`."""

import json
from pathlib import Path

import nbformat
import pytest
from nbclient import NotebookClient
from nbformat import v4

from conftest import CACHE_DIR_VAR, DATA_DIR_VAR, JUPYTER_PATH_VAR, COMPAT_KERNEL

CELL_TIMEOUT_S = 120
ALIAS_CONFIG = {"imports": {"@lib/": "./lib/"}}
HELPER_SOURCE = 'export const greet = (name: string): string => "hello " + name;\n'


@pytest.fixture
def notebook_dir(tmp_path, data_dir, monkeypatch):
    monkeypatch.setenv(DATA_DIR_VAR, data_dir)
    monkeypatch.delenv(JUPYTER_PATH_VAR, raising=False)
    monkeypatch.setenv("DENO_NO_UPDATE_CHECK", "1")
    monkeypatch.setenv("DENO_DIR", str(tmp_path / "deno-dir"))
    monkeypatch.setenv(CACHE_DIR_VAR, str(tmp_path / "cdpk-cache"))
    nb = tmp_path / "nb"
    (nb / "lib").mkdir(parents=True)
    (nb / "deno.json").write_text(json.dumps(ALIAS_CONFIG))
    (nb / "lib" / "helper.ts").write_text(HELPER_SOURCE)
    return nb


def run_notebook(nb_dir: Path, sources):
    nb = v4.new_notebook(cells=[v4.new_code_cell(src) for src in sources])
    nb.metadata["kernelspec"] = {"name": COMPAT_KERNEL, "display_name": "Deno", "language": "typescript"}
    client = NotebookClient(nb, timeout=CELL_TIMEOUT_S, allow_errors=True, resources={"metadata": {"path": str(nb_dir)}})
    client.execute()
    return nb


def stream_text(cell):
    return "".join(o["text"] for o in cell.outputs if o.output_type == "stream" and o["name"] == "stdout")


def test_DENOC_015_metadata_deno_opens_on_bun(notebook_dir):
    nb = run_notebook(notebook_dir, ["console.log(typeof Bun, process.versions.bun, typeof Deno)"])
    kind, version, deno = stream_text(nb.cells[0]).split()
    assert (kind, deno) == ("object", "object")
    assert version == "1.4.5"


def test_DENOC_001_cell_alias_import(notebook_dir):
    nb = run_notebook(notebook_dir, ['import { greet } from "@lib/helper.ts";\nconsole.log(greet("world"));'])
    assert [o.output_type for o in nb.cells[0].outputs] == ["stream"], nb.cells[0].outputs
    assert stream_text(nb.cells[0]) == "hello world\n"


def test_DENOC_009_cell_error_names_member(notebook_dir):
    nb = run_notebook(notebook_dir, ["Deno.serve(() => new Response('x'))", "1 + 1"])
    errors = [o for o in nb.cells[0].outputs if o.output_type == "error"]
    assert len(errors) == 1
    assert "Deno.serve" in errors[0]["evalue"] and "not supported on the Bun kernel" in errors[0]["evalue"]
    # allow_errors keeps going: the kernel is still usable.
    assert any(o.output_type == "execute_result" for o in nb.cells[1].outputs)
