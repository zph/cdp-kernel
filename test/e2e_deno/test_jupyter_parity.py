"""DENOC-010, DENOC-013: Deno.jupyter and the interactive globals behave in the
Bun compat kernel as in the oracle Deno kernel: the same iopub message types
and content, and the same input requests."""

import pytest

from conftest import kernel_pair

COMPARED_TYPES = {"display_data", "update_display_data", "execute_result", "error", "stream"}
STDIN_ANSWER_YES = "y"
STDIN_ANSWER_NO = "n"
STDIN_ANSWER_EMPTY = ""


def _clean(content):
    out = {k: v for k, v in content.items() if k != "execution_count"}
    if "transient" in out and not out["transient"]:
        out["transient"] = {}
    return out


def summarize(run):
    """The comparable view of a run: message types and content in order. Tracebacks and the
    compat kernel's own stderr notices are not part of the Deno contract."""
    out = []
    for m in run.messages:
        if m.msg_type not in COMPARED_TYPES:
            continue
        if m.msg_type == "stream" and m.content["name"] != "stdout":
            continue
        content = _clean(m.content)
        if m.msg_type == "error":
            content = {"ename": content["ename"], "evalue": content["evalue"]}
        out.append((m.msg_type, content, m.metadata if m.msg_type != "error" else None))
    return out


@pytest.fixture(scope="module")
def parity(data_dir):
    with kernel_pair(data_dir) as p:
        yield p


def assert_same(parity, code, **kwargs):
    c, o = parity.both(code, **kwargs)
    assert c.reply["status"] == o.reply["status"], f"reply status differs for {code!r}: {c.reply} / {o.reply}"
    sc, so = summarize(c), summarize(o)
    assert sc == so, f"iopub differs for {code!r}\ncompat: {sc}\noracle: {so}"
    return sc


def test_DENOC_010_display_raw_with_display_id(parity):
    out = assert_same(parity, 'await Deno.jupyter.display({"text/plain": "x", "text/html": "<b>x</b>"}, {raw: true, display_id: "d1"})')
    assert out[0][0] == "display_data" and out[0][1]["transient"] == {"display_id": "d1"}


def test_DENOC_010_display_update_with_display_id(parity):
    assert_same(parity, 'await Deno.jupyter.display({"text/plain": "one"}, {raw: true, display_id: "d2"})')
    out = assert_same(parity, 'await Deno.jupyter.display({"text/plain": "two"}, {raw: true, update: true, display_id: "d2"})')
    assert out[0][0] == "update_display_data"


def test_DENOC_010_display_formats_a_value(parity):
    assert_same(parity, "await Deno.jupyter.display({a: 1, b: [true, null]})")


def test_DENOC_010_broadcast_display_and_stream(parity):
    assert_same(parity, 'await Deno.jupyter.broadcast("display_data", {data: {"text/plain": "b"}, metadata: {k: 1}, transient: {}})')
    assert_same(parity, 'await Deno.jupyter.broadcast("stream", {name: "stdout", text: "hello\\n"})')


def test_DENOC_010_broadcast_returns_a_promise(parity):
    assert_same(parity, 'console.log(String(Deno.jupyter.broadcast("stream", {name: "stdout", text: "x\\n"}) instanceof Promise))')


def test_DENOC_010_md(parity):
    out = assert_same(parity, "Deno.jupyter.md`**bold** and ${1 + 1}`")
    assert out[0][0] == "execute_result" and "text/markdown" in out[0][1]["data"]


def test_DENOC_010_html(parity):
    out = assert_same(parity, "Deno.jupyter.html`<b>${'<i>'}</b>`")
    assert out[0][0] == "execute_result" and "text/html" in out[0][1]["data"]


def test_DENOC_010_display_symbol_result(parity):
    assert_same(parity, '({[Symbol.for("Jupyter.display")]() { return {"text/plain": "custom", "application/json": {a: 1}}; }})')


def _input_case(parity, code, answer, allow_stdin=True):
    runs = []
    for client in (parity.compat, parity.oracle):
        runs.append(client.run_with_input(code, [answer] if allow_stdin else [], allow_stdin=allow_stdin))
    (c, creq), (o, oreq) = runs
    assert c.reply["status"] == o.reply["status"], f"{c.reply} / {o.reply}"
    assert summarize(c) == summarize(o), f"iopub differs\ncompat: {summarize(c)}\noracle: {summarize(o)}"
    assert creq == oreq, f"input requests differ\ncompat: {creq}\noracle: {oreq}"
    return summarize(c), creq


@pytest.mark.parametrize("answer, expected", [(STDIN_ANSWER_YES, "true"), (STDIN_ANSWER_NO, "false"), (STDIN_ANSWER_EMPTY, "false")])
def test_DENOC_013_confirm_answers(parity, answer, expected):
    out, requests = _input_case(parity, 'console.log(String(confirm("Proceed?")))', answer)
    assert len(requests) == 1
    assert out[-1][1]["text"] == f"{expected}\n"


def test_DENOC_013_prompt_without_default(parity):
    out, requests = _input_case(parity, 'console.log(JSON.stringify(prompt("Name?")))', "bob")
    assert len(requests) == 1 and out[-1][1]["text"] == '"bob"\n'


def test_DENOC_013_prompt_empty_answer_without_default(parity):
    _input_case(parity, 'console.log(JSON.stringify(prompt("Name?")))', "")


def test_DENOC_013_prompt_with_default_used_on_empty(parity):
    out, requests = _input_case(parity, 'console.log(JSON.stringify(prompt("Name?", "dflt")))', "")
    assert len(requests) == 1 and out[-1][1]["text"] == '"dflt"\n'


def test_DENOC_013_prompt_with_default_overridden(parity):
    out, _ = _input_case(parity, 'console.log(JSON.stringify(prompt("Name?", "dflt")))', "zed")
    assert out[-1][1]["text"] == '"zed"\n'


@pytest.mark.parametrize("code", [
    'console.log(JSON.stringify(prompt("Name?")))',
    'console.log(String(confirm("Proceed?")))',
])
def test_DENOC_013_allow_stdin_false(parity, code):
    _input_case(parity, code, STDIN_ANSWER_EMPTY, allow_stdin=False)
