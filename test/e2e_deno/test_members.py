"""DENOC-018: every implemented Deno member behaves in the Bun compat kernel as
it does in the oracle Deno's own jupyter kernel. Each case file of
test/deno-diff/cases runs as a cell on both kernels with the diff runners'
normalization; the effects (tree under the case dir) are read here after the cell.
"""

import json
import os
import re
import stat
from pathlib import Path

import pytest

from conftest import CASES_DIR, DIFF_HARNESS, DIFF_UTIL, PLAIN_BUN_KERNEL, eval_json, implemented_members, kernel_pair, single_kernel
from deno_harness import ANSI, Client

ISOLATE_PATTERN = re.compile(r"^export const isolate = true;$", re.M)
KERNEL_ENDING = {"exit"}
HEX_NAME = re.compile(r"[0-9a-f]{8,16}")
DIR_MARK = "<dir>"
RAND_MARK = "<rand>"
MEMBERS = implemented_members()
CASE_NAMES = sorted(p.stem for p in CASES_DIR.glob("*.ts"))
# Case files for members the shim already implements plus extra scenarios named after a member (Command.clearEnv).
RUNNABLE = sorted(set(MEMBERS) | set(CASE_NAMES))


def _isolated(name):
    path = CASES_DIR / f"{name}.ts"
    return path.exists() and bool(ISOLATE_PATTERN.search(path.read_text()))


def _norm_str(s, dirs):
    for d in dirs:
        s = s.replace(d, DIR_MARK)
    return HEX_NAME.sub(RAND_MARK, s)


def tree_effects(dir_, dirs):
    """Same lines as treeEffects in test/deno-diff/harness.ts: relative path, kind, permission bits, size."""
    lines = []

    def walk(current):
        for name in sorted(os.listdir(current)):
            full = os.path.join(current, name)
            rel = os.path.relpath(full, dir_)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode):
                lines.append(f"{rel} link -> {_norm_str(os.readlink(full), dirs)}")
            elif stat.S_ISDIR(st.st_mode):
                lines.append(f"{rel} dir {oct(st.st_mode & 0o777)[2:]}")
                walk(full)
            else:
                lines.append(f"{rel} file {oct(st.st_mode & 0o777)[2:]} {st.st_size}")

    walk(dir_)
    return [_norm_str(line, dirs) for line in lines]


def case_cell(name, dir_):
    """A cell that runs the case like runCase in harness.ts and returns the
    observation as a text/plain display bundle, so quoting and colour of the
    kernel's own result formatting never matter. Only Deno and local modules are
    imported: a `node:` import in a cell makes the oracle fetch @types/node."""
    return f"""await (async () => {{
  const h = await import({json.dumps(DIFF_HARNESS.as_uri())});
  const u = await import({json.dumps(DIFF_UTIL.as_uri())});
  const dir = {json.dumps(dir_)};
  let value = undefined;
  let error = null;
  try {{
    const mod = await import({json.dumps((CASES_DIR / (name + ".ts")).as_uri())});
    value = await mod.default({{ dir }});
  }} catch (e) {{
    error = u.describeError(e);
  }}
  const text = JSON.stringify({{ value: h.normalize(value, [dir, Deno.realPathSync(dir)]), error }});
  return {{ [Symbol.for("Jupyter.display")]() {{ return {{ "text/plain": text }}; }} }};
}})();"""


def observe(client: Client, name, dir_):
    os.makedirs(dir_, exist_ok=True)
    real = os.path.realpath(dir_)
    run = client.run(case_cell(name, dir_))
    results = run.of_type("execute_result")
    if run.reply["status"] != "ok" or len(results) != 1:
        return {"cell": run.reply.get("status"), "ename": run.reply.get("ename"), "evalue": run.reply.get("evalue")}
    body = json.loads(results[0].content["data"]["text/plain"])
    body["effects"] = tree_effects(dir_, [dir_, real])
    return body


def compare_case(p, name):
    base = p.cwd.parent
    c = observe(p.compat, name, str(base / "compat-cases" / name))
    o = observe(p.oracle, name, str(base / "oracle-cases" / name))
    assert c == o, f"{name}: compat kernel and oracle differ\ncompat:  {json.dumps(c, indent=1)}\noracle:  {json.dumps(o, indent=1)}"


@pytest.fixture(scope="module")
def shared_pair(data_dir):
    with kernel_pair(data_dir) as p:
        yield p


@pytest.mark.parametrize("name", [n for n in RUNNABLE if n not in KERNEL_ENDING and not _isolated(n)])
def test_DENOC_018_member(shared_pair, name):
    compare_case(shared_pair, name)


@pytest.mark.parametrize("name", [n for n in RUNNABLE if n not in KERNEL_ENDING and _isolated(n)])
def test_DENOC_018_isolated_member(data_dir, name):
    with kernel_pair(data_dir) as p:
        compare_case(p, name)


def test_DENOC_018_exit_ends_the_runtime(data_dir):
    code = ('Deno.writeTextFileSync("before.txt", "1");\n'
            'Deno.exit(7);\n'
            'Deno.writeTextFileSync("after.txt", "1");')
    with kernel_pair(data_dir) as p:
        p.compat.execute(code)
        p.oracle.execute(code)
        # The oracle process ends without replying; the compat kernel reports the runtime's death and stays up.
        p.oracle.wait_for(lambda: not p.oracle.km.is_alive(), "oracle Deno process ended by Deno.exit")
        p.compat.wait_for(
            lambda: any(m.msg_type == "error" and m.content["ename"] == "RuntimeExited" for m in p.compat.messages()),
            "compat kernel death notice",
        )
        assert sorted(os.listdir(p.cwd)) == ["before.txt"], "statements after Deno.exit ran"
        after = p.compat.run("1 + 1")
        assert after.reply["status"] == "ok"
        assert ANSI.sub("", after.of_type("execute_result")[0].content["data"]["text/plain"]) == "2"


def test_DENOC_018_every_member_has_a_case():
    missing = [m for m in MEMBERS if not (CASES_DIR / f"{m}.ts").exists()]
    assert not missing, f"implemented members without a differential case: {missing}"
    assert len(MEMBERS) == len(set(MEMBERS))


def test_DENOC_018_ansi_colour_output_unchanged_by_compat_mode(data_dir, shared_pair):
    # Kernel output colours are the kernel's own (bootstrap forces them; design D12, R8), so compat mode must
    # leave them exactly as the plain Bun kernel prints them. The oracle Deno kernel prints uncoloured
    # `console.log` text, which is a deliberate difference, not compared.
    code = "console.log({a: 1, b: 'x'}); console.error([1, true])"
    compat = shared_pair.compat.run(code)
    with single_kernel(data_dir, PLAIN_BUN_KERNEL) as plain_kernel:
        plain = plain_kernel.run(code)
    assert compat.stream_text("stdout") == plain.stream_text("stdout") != ""
    assert compat.stream_text("stderr") == plain.stream_text("stderr") != ""
    assert "\x1b[" in compat.stream_text("stdout")


def test_DENOC_020_env_key_sets_equal(shared_pair):
    expr = "Object.keys(Deno.env.toObject()).sort()"
    c = eval_json(shared_pair.compat, expr)
    o = eval_json(shared_pair.oracle, expr)
    # Both kernels were started with exactly shared_pair.env. A key outside it was added by the kernel
    # process itself; the oracle Deno may add some for its own runtime, and the compat kernel must add
    # the same ones, so the full sets are equal and so are the added subsets.
    supplied = set(shared_pair.env)
    assert set(c) - supplied == set(o) - supplied, "keys added by the compat kernel differ from the oracle's"
    assert set(c) == set(o), f"only compat: {sorted(set(c) - set(o))}; only oracle: {sorted(set(o) - set(c))}"
