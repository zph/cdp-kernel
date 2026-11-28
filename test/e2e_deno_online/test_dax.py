"""DENOC-014 (and DENOC-021's dax coverage): every dax member the corpus uses
behaves in the Bun compat kernel as in the oracle Deno kernel, for each way a
notebook imports dax. Real network; the compat kernel has no test hooks."""

import contextlib
import json
import re
import tempfile
from pathlib import Path

import pytest

import denoc_e2e_conftest as support

CASES_FILE = Path(__file__).resolve().parent / "dax-cases.json"
SCAN_JSON = support.ROOT / ".logs" / "deno-corpus-scan.json"
CASES = json.loads(CASES_FILE.read_text())
ANSI = re.compile(r"\x1b\[[0-9;]*m")
STACK_FRAME = re.compile(r"^\s+at ")
ALIAS_NAME = "dax"
JSR_SPEC = "jsr:@david/dax@0.42.0"
STYLES = {
    "jsr": JSR_SPEC,
    "deno_land_0_38_0": "https://deno.land/x/dax@0.38.0/mod.ts",
    "deno_land_0_39_2": "https://deno.land/x/dax@0.39.2/mod.ts",
    "import_map_alias": ALIAS_NAME,
}


def case_id(member):
    return re.sub(r"[^A-Za-z0-9]+", "_", member).strip("_")


@pytest.fixture(scope="module")
def pairs(data_dir):
    stack = contextlib.ExitStack()
    cache = {}

    def get(style):
        if style not in cache:
            nb = None
            if style == "import_map_alias":
                nb = Path(tempfile.mkdtemp(prefix="cdpk-dax-nb-"))
                (nb / "deno.json").write_text(json.dumps({"imports": {ALIAS_NAME: JSR_SPEC}}))
            cache[style] = stack.enter_context(support.kernel_pair(data_dir, cwd=nb))
        return cache[style]

    try:
        yield get
    finally:
        stack.close()


def observe(client, spec, code):
    cell = f'{{\n  const {{ default: $ }} = await import({json.dumps(spec)});\n{code}\n}}'
    run = client.run(cell)
    out = {
        "status": run.reply["status"],
        "stdout": ANSI.sub("", run.stream_text("stdout")),
        # Stack frames name each runtime's own files and are not part of what dax prints.
        "stderr": "\n".join(line for line in ANSI.sub("", run.stream_text("stderr")).split("\n") if not STACK_FRAME.match(line)),
    }
    if run.reply["status"] != "ok":
        out["error"] = f'{run.reply.get("ename")}: {run.reply.get("evalue")}'
        out["stderr"] = ""  # the compat kernel adds its own failure notice
    return out


@pytest.mark.parametrize("style", list(STYLES))
@pytest.mark.parametrize("member", list(CASES), ids=case_id)
def test_DENOC_014_member(pairs, member, style):
    pair = pairs(style)
    spec = STYLES[style]
    code = CASES[member]["code"]
    compat = observe(pair.compat, spec, code)
    oracle = observe(pair.oracle, spec, code)
    # Colours are the kernels' own (stripped); everything else must match, stderr included.
    assert compat == oracle, f"{member} via {style} ({CASES[member]['expect']})\ncompat: {compat}\noracle: {oracle}"


def test_DENOC_021_DENOC_014_dax_cases_cover_every_member():
    for member, case in CASES.items():
        assert isinstance(case.get("code"), str) and case["code"], member
        assert isinstance(case.get("expect"), str) and case["expect"], member
    if SCAN_JSON.exists():
        used = set(json.loads(SCAN_JSON.read_text())["dax"]["members"])
        assert used <= set(CASES), f"dax members the corpus scan reports without a case: {sorted(used - set(CASES))}"
