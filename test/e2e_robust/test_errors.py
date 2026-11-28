"""Errors inside a cell on the Bun kernel. P1a covers BUNK-035 without checkpoints; P2 adds the
checkpoint and rollback assertions to the shadowing test."""

import pytest

from harness import HANG_GUARD_S

SHADOWED = ["Buffer", "process", "console", "JSON", "Promise", "Object", "Map", "Set", "String", "Error",
            "Symbol", "Reflect", "TextDecoder", "Uint8Array", "Atomics"]
PROMPT_ANSWER = "answered"


@pytest.mark.parametrize("name", SHADOWED)
def test_shadowing_runtime_globals(kernel, name):
    """BUNK-035: after a cell overwrites a global the runtime uses, replies, results, display, errors,
    output, prompt, checkpoints and rollback all still work."""
    assert kernel.run(f"const {name} = 1").reply["status"] == "ok"

    run = kernel.run('jupyter.display("display-ok"); 40 + 2')
    assert run.reply["status"] == "ok", run.reply
    assert run.of_type("execute_result")[0].plain() == "42"
    assert any("display-ok" in str(m.content["data"]) for m in run.of_type("display_data"))

    failed = kernel.run("null.x")
    assert failed.reply["status"] == "error"
    assert len(failed.of_type("error")) == 1

    if name not in ("console", "process"):
        assert "log-ok" in kernel.run('console.log("log-ok")').stream_text("stdout")
    assert "pipe-ok" in kernel.run('await Bun.write(Bun.stdout, "pipe-ok\\n")').stream_text("stdout")

    msg_id = kernel.execute('prompt("question?")', allow_stdin=True)
    request = kernel.kc.get_stdin_msg(timeout=HANG_GUARD_S)
    assert request["content"]["prompt"].startswith("question?")
    kernel.kc.input(PROMPT_ANSWER)
    assert kernel.reply(msg_id)["status"] == "ok"

    # P2: checkpoints and rollback keep working too.
    assert kernel.run('const shadowExtra = 1; throw new Error("fail")').reply["status"] == "error"
    listed = kernel.run("(await jupyter.checkpoints()).some((c) => c.phase === \"pre\" && c.failed)")
    assert listed.reply["status"] == "ok", listed.reply
    assert listed.of_type("execute_result")[0].plain() == "true"
    rolled = kernel.run("await jupyter.rollback()")
    assert rolled.reply["status"] == "ok", rolled.reply
    assert kernel.run('typeof shadowExtra === "undefined"').of_type("execute_result")[0].plain() == "true"


THROWN = ['new Error("e")', '"s"', "null", "undefined", "42", "{ a: 1 }"]
LONG_WAIT_MS = 30_000  # only reached when the behaviour is missing; the passing path never waits


@pytest.mark.parametrize("value", THROWN)
def test_throw_any_value(kernel, value):
    """BUNK-029: throwing any value gives one error message, an error reply, and a kernel ready for the next cell."""
    run = kernel.run(f"throw {value}")
    assert run.reply["status"] == "error", run.reply
    assert len(run.of_type("error")) == 1
    assert kernel.run("1 + 1").of_type("execute_result")[0].plain() == "2"


@pytest.mark.parametrize("trigger", [
    'Promise.reject(new Error("bg-reject"))',
    'setTimeout(() => { throw new Error("bg-throw") }, 0)',
])
def test_unhandled_during_cell_fails_cell(kernel, trigger):
    """BUNK-030: an unhandled rejection or uncaught exception while the cell runs completes the cell as error."""
    run = kernel.run(f"{trigger}; await new Promise((r) => setTimeout(r, {LONG_WAIT_MS})); 'finished'")
    assert run.reply["status"] == "error", run.reply
    assert not run.of_type("execute_result")


def test_unhandled_after_cell_is_late_output(kernel):
    """BUNK-031: an exception from a timer after its cell completed is late output under that cell, and the
    runtime stays alive."""
    pid = kernel.bun_pid()
    flag = kernel.cwd / "go"
    first = kernel.run(f"""
const fs = (await import("node:fs")).default;
const iv = setInterval(() => {{ if (fs.existsSync({str(flag)!r})) {{ clearInterval(iv); throw new Error("late-throw") }} }}, 5);
""")
    assert first.reply["status"] == "ok"
    flag.write_text("")
    kernel.wait_for(lambda: any("late-throw" in m.content.get("text", "") for m in kernel.messages(first.msg_id)),
                    "late error under its own cell")
    assert kernel.bun_pid() == pid


def test_object_literal_cell_runs_once(kernel):
    """BUNK-032: a cell starting with { that fails at runtime reports one error and runs once."""
    run = kernel.run("{ a: (globalThis.runs = (globalThis.runs ?? 0) + 1, null).x }")
    assert run.reply["status"] == "error", run.reply
    assert len(run.of_type("error")) == 1
    assert kernel.run("globalThis.runs").of_type("execute_result")[0].plain() == "1"


def test_unformattable_result_is_error(kernel):
    """BUNK-033: a result whose display throws completes the cell as error, with one error message."""
    run = kernel.run('({ [Symbol.for("Jupyter.display")]() { throw new Error("fmt") } })')
    assert run.reply["status"] == "error", run.reply
    assert len(run.of_type("error")) == 1


def test_stop_on_error_aborts_queued(kernel):
    """BUNK-034 (black-box; test/stop-on-error.test.ts is the discriminating test): requests queued behind a
    failing cell are aborted."""
    flag = kernel.cwd / "go"
    first = kernel.execute(f"""
const fs = (await import("node:fs")).default;
await new Promise((r) => {{ const iv = setInterval(() => {{ if (fs.existsSync({str(flag)!r})) {{ clearInterval(iv); r() }} }}, 5) }});
throw new Error("first fails");
""")
    queued = [kernel.execute(f"globalThis.ran{i} = true") for i in range(3)]
    flag.write_text("")
    assert kernel.reply(first)["status"] == "error"
    assert [kernel.reply(q)["status"] for q in queued] == ["aborted"] * 3


def test_earlier_cell_timer_throw_during_later_cell_is_late_output(kernel):
    """BUNK-031: an uncaught exception from an earlier cell's timer, raised while a later cell runs, is late output
    of the earlier cell; the later cell completes ok."""
    go, thrown = kernel.cwd / "go", kernel.cwd / "thrown"
    first = kernel.run(f"""
const fs = (await import("node:fs")).default;
const iv = setInterval(() => {{
  if (fs.existsSync({str(go)!r})) {{ clearInterval(iv); fs.writeFileSync({str(thrown)!r}, ""); throw new Error("old-throw") }}
}}, 5);
""")
    assert first.reply["status"] == "ok"
    second = kernel.run(f"""
const fs = (await import("node:fs")).default;
fs.writeFileSync({str(go)!r}, "");
await new Promise((r) => {{ const iv = setInterval(() => {{ if (fs.existsSync({str(thrown)!r})) {{ clearInterval(iv); setImmediate(r) }} }}, 5) }});
"second-ok"
""")
    assert second.reply["status"] == "ok", second.reply
    kernel.wait_for(lambda: any("old-throw" in m.content.get("text", "") for m in kernel.messages(first.msg_id)),
                    "the old timer's error under its own cell")


def test_rejection_while_idle_is_late_output(kernel):
    """BUNK-031: an unhandled rejection while no cell runs is late output, and the runtime stays alive."""
    pid = kernel.bun_pid()
    flag = kernel.cwd / "go"
    first = kernel.run(f"""
const fs = (await import("node:fs")).default;
const iv = setInterval(() => {{ if (fs.existsSync({str(flag)!r})) {{ clearInterval(iv); Promise.reject(new Error("idle-reject")) }} }}, 5);
""")
    flag.write_text("")
    kernel.wait_for(lambda: any("idle-reject" in m.content.get("text", "") for m in kernel.messages()), "late rejection")
    assert kernel.bun_pid() == pid
    assert first.reply["status"] == "ok"


def test_kernel_namespace_cannot_be_replaced(kernel):
    """BUNK-035: a cell that assigns or deletes globalThis.__cdpk does not break later imports."""
    kernel.run("try { globalThis.__cdpk = 0 } catch {}\ntry { delete globalThis.__cdpk } catch {}")
    run = kernel.run('import { sep } from "node:path"; sep')
    assert run.reply["status"] == "ok", run.reply
    assert run.of_type("execute_result")[0].plain().strip("'\"") == "/"
