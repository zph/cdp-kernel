"""Checkpoints and rollback on the Bun kernel: BUNK-001..017."""

import json

MARK = "@@VALUE@@"
FAIL = 'throw new Error("boom")'
BIG_BYTES = "65 * 2 ** 20"  # over CHECKPOINT_BINDING_MAX_BYTES (64 MiB)


def value(kernel, expr, before=""):
    """The JSON value of `expr`, awaited, evaluated in a cell of its own, after the statements `before`."""
    run = kernel.run(f"{before}\nconsole.log({MARK!r} + JSON.stringify(await ({expr})))")
    assert run.reply["status"] == "ok", run.reply
    lines = [line for line in run.stream_text().splitlines() if line.startswith(MARK)]
    assert lines, run.messages
    return json.loads(lines[-1][len(MARK):])


def ok(kernel, code):
    run = kernel.run(code)
    assert run.reply["status"] == "ok", run.reply
    return run


def fail(kernel, code):
    run = kernel.run(code)
    assert run.reply["status"] == "error", run.reply
    return run


def checkpoints(kernel):
    return value(kernel, "jupyter.checkpoints()")


def find(cps, count, phase):
    hits = [c for c in cps if c["count"] == count and c["phase"] == phase]
    assert hits, (count, phase, cps)
    return hits[0]


def notices(run, key):
    return [m for m in run.messages
            if m.msg_type == "stream" and key in (m.metadata.get("cdp_kernel") or {})]


def test_precell_checkpoint_taken_before_code(kernel):
    """BUNK-001 BUNK-004: the pre-cell checkpoint holds the bindings from before any statement of the cell ran."""
    ok(kernel, "const a = 1")
    n = fail(kernel, f"a = 2; {FAIL}").reply["execution_count"]
    pre = find(checkpoints(kernel), n, "pre")
    assert "a" in pre["names"]
    ok(kernel, "await jupyter.rollback()")
    assert value(kernel, "a") == 1


def test_postcell_checkpoint_ok_and_error(kernel):
    """BUNK-002: a post-cell checkpoint is recorded for a cell that completes ok and for one that fails."""
    n_ok = ok(kernel, "const b = 1").reply["execution_count"]
    assert "b" in find(checkpoints(kernel), n_ok, "post")["names"]
    n_err = fail(kernel, f"const c = 2; {FAIL}").reply["execution_count"]
    assert "c" in find(checkpoints(kernel), n_err, "post")["names"]


def test_too_large_binding_is_reference_only(kernel):
    """BUNK-003: a binding over CHECKPOINT_BINDING_MAX_BYTES, a class instance and a function are reference-only;
    plain data is deep-copied."""
    n = ok(kernel, f"""
const big = new Uint8Array({BIG_BYTES});
class K {{ m() {{ return 1 }} }}
const inst = new K();
const fn = () => 1;
const plain = {{ m: new Map([[1, 2]]), d: new Date(0), s: "x" }};
""").reply["execution_count"]
    post = find(checkpoints(kernel), n, "post")
    assert {"big", "K", "inst", "fn"} <= set(post["referenceOnly"]), post
    assert "plain" in post["names"] and "plain" not in post["referenceOnly"], post


def test_rollback_after_fail_then_ok_cell(kernel):
    """BUNK-005: the failed cell's pre-cell checkpoint is kept even after newer cells push it past CHECKPOINT_KEEP."""
    ok(kernel, "let v = 1")
    fail(kernel, f"v = 2; {FAIL}")
    ok(kernel, "const w = 3")
    ok(kernel, "const w2 = 4")
    ok(kernel, "await jupyter.rollback()")
    assert value(kernel, "[v, typeof w, typeof w2]") == [1, "undefined", "undefined"]


def test_uncloneable_binding_cell_runs(kernel):
    """BUNK-006: a binding whose deep copy throws (nested throwing getter, detached ArrayBuffer) is reference-only and
    the cell runs as without checkpoints."""
    run = ok(kernel, """
const g = { inner: { get bad() { throw new Error("getter") } } };
const d = new ArrayBuffer(8); d.transfer();
7
""")
    assert run.of_type("execute_result")[0].plain() == "7"
    post = find(checkpoints(kernel), run.reply["execution_count"], "post")
    assert {"g", "d"} <= set(post["referenceOnly"]), post


def test_checkpoint_does_not_touch_bindings(kernel):
    """BUNK-007: taking checkpoints runs no top-level getter and no proxy trap, and leaves every binding identical."""
    ok(kernel, """
Object.defineProperty(globalThis, "acc", { get() { globalThis.hits = (globalThis.hits ?? 0) + 1; return 1 }, configurable: true });
const holder = { p: new Proxy({}, { ownKeys() { globalThis.trapped = true; return [] }, get() { globalThis.trapped = true } }) };
const o = { x: 1 };
globalThis.alias = o;
""")
    fail(kernel, FAIL)
    assert value(kernel, "[typeof hits, typeof trapped, o === alias]") == ["undefined", "undefined", True]


def test_no_checkpoints_flag(kernel_nockpt):
    """BUNK-008: with --no-checkpoints, jupyter.rollback() and jupyter.checkpoints() throw an error saying checkpoints
    are off. (That no checkpoint op is sent is checked at target level in test/checkpoint-interrupt.test.ts.)"""
    ok(kernel_nockpt, "const a = 1")
    fail(kernel_nockpt, FAIL)
    for call in ("jupyter.rollback()", "jupyter.checkpoints()"):
        run = fail(kernel_nockpt, f"await {call}")
        assert "checkpoints are off" in run.reply["evalue"], run.reply


def test_failed_cell_leaves_bindings(kernel):
    """BUNK-010: a failed cell's bindings stay as it left them, and its pre-cell checkpoint is kept."""
    ok(kernel, "let x = 1")
    n = fail(kernel, f"x = 2; const y = 3; {FAIL}").reply["execution_count"]
    assert value(kernel, "[x, y]") == [2, 3]
    find(checkpoints(kernel), n, "pre")


def test_failure_notice_before_reply(kernel):
    """BUNK-011: a failed cell's stderr carries a notice, before its reply, naming the added and changed bindings and
    the rollback call."""
    ok(kernel, "const keepme = 1; let changed = 1")
    run = fail(kernel, f"changed = 2; const tmp = 5; {FAIL}")
    found = notices(run, "checkpoint")
    assert len(found) == 1, run.messages
    notice = found[0]
    # iopub and shell are separate sockets, so their relative arrival order is not observable here. On iopub the
    # kernel publishes error, then the notice, then (after execute_reply) idle.
    error = run.of_type("error")[0]
    idle = [m for m in kernel.messages(run.msg_id)
            if m.msg_type == "status" and m.content["execution_state"] == "idle"][0]
    assert error.seq < notice.seq < idle.seq
    meta = notice.metadata["cdp_kernel"]["checkpoint"]
    assert meta["added"] == ["tmp"], meta
    assert meta["changed"] == ["changed"], meta
    assert meta["count"] == run.reply["execution_count"]
    text = notice.content["text"]
    assert "tmp" in text and "changed" in text and "await jupyter.rollback()" in text
    assert notice.content["name"] == "stderr"


def test_rollback_restores_four_ways(kernel):
    """BUNK-012: rollback deletes added bindings, assigns fresh deep copies, reassigns live references, and returns a
    report."""
    ok(kernel, "const data = { a: 1 }; let num = 1; let fn = () => 1")
    fail(kernel, f"data.a = 99; num = 2; fn = () => 2; const added = 1; {FAIL}")
    report = value(kernel, "jupyter.rollback()")
    assert report["from"]["phase"] == "pre", report
    assert "added" in report["removed"], report
    assert {"data", "num", "fn"} <= set(report["restored"]), report
    assert "fn" in report["referenceOnly"], report
    assert value(kernel, "[data.a, num, typeof added, fn()]") == [1, 1, "undefined", 1]
    # Fresh copies: a second rollback restores data.a again, though the first copy was mutated.
    ok(kernel, "data.a = 50")
    ok(kernel, "await jupyter.rollback()")
    assert value(kernel, "data.a") == 1


def test_rollback_restores_name_the_cell_declares(kernel):
    """BUNK-012: a name the rolling-back cell declares (`var counter;`, no initializer) that the checkpoint holds is
    restored and reported, not skipped. Under a skip-declared-names rule `counter` would stay 5."""
    ok(kernel, "let counter = 0")
    fail(kernel, f"counter = 5; {FAIL}")
    got = value(kernel, 'jupyter.rollback().then((r) => [counter, r.restored.includes("counter")])',
                before="var counter;")
    assert got == [0, True], got


def test_rollback_clears_declared_name_checkpoint_lacks(kernel):
    """BUNK-012: a name the rolling-back cell declares on a branch it does not reach, that the checkpoint does not
    hold, is set to undefined and listed as cleared. Under a skip rule `done` would keep the failed run's [1]."""
    fail(kernel, f"if (true) {{ var done = [1] }}; {FAIL}")
    got = value(kernel, 'jupyter.rollback().then((r) => [done === undefined, r.cleared.includes("done")])',
                before="if (false) { var done = [] }")
    assert got == [True, True], got


def test_rollback_blocked_name_is_reported_not_thrown(kernel):
    """BUNK-012: a non-configurable global that cannot be deleted is listed in `blocked`; the other names are still
    restored and removed, and rollback does not throw. Before the fix it threw a raw TypeError half-way, after the
    added names were deleted and with no report."""
    ok(kernel, 'Object.defineProperty(globalThis, "API", { value: "x" }); let a = 1')
    fail(kernel, f'a = 2; const added = 1; Object.defineProperty(globalThis, "LOCKED", {{ value: 1 }}); {FAIL}')
    report = value(kernel, "jupyter.rollback()")
    assert "LOCKED" in [b["name"] for b in report["blocked"]], report
    assert "added" in report["removed"] and "a" in report["restored"], report
    assert value(kernel, '[typeof added, a, globalThis.API, globalThis.LOCKED]') == ["undefined", 1, "x", 1]


def test_rollback_to_count(kernel):
    """BUNK-013: rollback({ to: n }) restores the pre-cell checkpoint of execution count n."""
    ok(kernel, "let t = 1")
    n = ok(kernel, "t = 2").reply["execution_count"]
    ok(kernel, f"await jupyter.rollback({{ to: {n} }})")
    assert value(kernel, "t") == 1


def test_rollback_to_evicted_throws_and_changes_nothing(kernel):
    """BUNK-013: rollback({ to: n }) for a checkpoint no longer kept throws naming the kept counts, and changes
    nothing."""
    n = ok(kernel, "let e = 1").reply["execution_count"]
    for i in range(2, 5):
        ok(kernel, f"e = {i}")
    run = fail(kernel, f"await jupyter.rollback({{ to: {n} }})")
    before, _, after = run.reply["evalue"].partition("kept")
    assert f"[{n}]" in before and "[" in after, run.reply
    assert value(kernel, "e") == 4


def test_rollback_keep_names(kernel):
    """BUNK-014: rollback({ keep }) leaves the listed bindings unchanged."""
    ok(kernel, "let done = 0; let other = 0")
    fail(kernel, f"done = 5; other = 5; {FAIL}")
    report = value(kernel, 'jupyter.rollback({ keep: ["done"] })')
    assert "done" in report["kept"], report
    assert value(kernel, "[done, other]") == [5, 0]


def test_rollback_without_failed_cell_throws(kernel):
    """BUNK-015: rollback() with no failed cell's checkpoint kept throws and changes nothing."""
    ok(kernel, "let q = 1")
    ok(kernel, "q = 2")
    run = fail(kernel, "await jupyter.rollback()")
    assert "no failed cell" in run.reply["evalue"], run.reply
    assert value(kernel, "q") == 2


def test_rollback_from_timer_or_earlier_cell_throws(kernel):
    """BUNK-012: rollback() is a call made by a cell ("WHEN a cell calls ..."); a timer of an earlier cell, running
    while a later cell runs, is not the calling cell, so it throws and changes nothing. (BUNK-015 does not cover
    this: it is only the no-failed-cell case.)"""
    go = kernel.cwd / "go"
    result = kernel.cwd / "result"
    ok(kernel, "let z = 1")
    fail(kernel, f"z = 2; {FAIL}")
    ok(kernel, f"""
const fs = await import("node:fs");
const poll = setInterval(() => {{
  if (!fs.existsSync({str(go)!r})) return;
  clearInterval(poll);
  Promise.resolve().then(() => jupyter.rollback()).then(
    () => fs.writeFileSync({str(result)!r}, "OK"),
    (e) => fs.writeFileSync({str(result)!r}, "ERR " + e.message));
}}, 10);
""")
    ok(kernel, f"""
fs.writeFileSync({str(go)!r}, "");
while (!fs.existsSync({str(result)!r})) await new Promise((r) => setTimeout(r, 10));
""")
    text = result.read_text()
    assert text.startswith("ERR") and "running cell" in text, text
    assert value(kernel, "z") == 2


def test_checkpoints_listing_fields(kernel):
    """BUNK-016: jupyter.checkpoints() lists each kept checkpoint's count, phase, names, reference-only names and
    deep-copy bytes."""
    n = ok(kernel, 'const s = "x".repeat(1000); const f = () => 1').reply["execution_count"]
    cps = checkpoints(kernel)
    for cp in cps:
        assert set(cp) >= {"count", "phase", "failed", "names", "referenceOnly", "bytes"}, cp
    post = find(cps, n, "post")
    assert {"s", "f"} <= set(post["names"]) and post["referenceOnly"] == ["f"], post
    assert post["bytes"] >= 1000, post
    assert post["failed"] is False


def test_rerun_after_rollback_redeclares(kernel):
    """BUNK-017: the names the rolled-back cell redeclares still exist after rollback (an earlier ok cell made them),
    holding their old values; running the cell again redeclares const, let and class without "already declared" and
    sees the new values."""
    ok(kernel, "const base = 10; const k = 100; class C { v() { return 1 } }; let m = 200")
    fail(kernel, f"const k = 1; class C {{ v() {{ return 5 }} }}; let m = 2; {FAIL}")
    ok(kernel, "await jupyter.rollback()")
    assert value(kernel, "[k, new C().v(), m]") == [100, 1, 200]
    run = ok(kernel, "const k = 1; class C { v() { return 2 } }; let m = 2; base + k + m + new C().v()")
    assert run.of_type("execute_result")[0].plain() == "15"


def test_typed_arrays_with_named_properties_are_reference_only(kernel):
    """BUNK-007: a typed array with an own named property (found by describe(), never by listing its indices) is
    reference-only; a plain one is a copy. Guards the describe() format against Bun upgrades."""
    ok(kernel, 'const plain = new Uint8Array(4); const tagged = new Uint8Array(4); tagged.tag = 1; '
               'const big = new Float64Array(1 << 20); big.note = "x"')
    newest = checkpoints(kernel)[-1]
    assert {"tagged", "big"} <= set(newest["referenceOnly"]), newest
    assert "plain" in newest["names"] and "plain" not in newest["referenceOnly"], newest
