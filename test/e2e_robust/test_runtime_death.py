"""Runtime death on the Bun kernel: BUNK-018..023 (restore after death: BUNK-019..021)."""

import json
import os
import re
import signal

from harness import alive

LINES = 10_000


def _number_after(text, label):
    return int(re.search(label + r" (\d+)", text).group(1))


def test_runtime_exit_reply(kernel):
    """BUNK-018: process.exit(3) mid-cell replies RuntimeExited naming the code; the next cell runs."""
    run = kernel.run("console.log('before'); process.exit(3)")
    assert run.reply["status"] == "error", run.reply
    assert run.reply["ename"] == "RuntimeExited", run.reply
    assert "3" in run.reply["evalue"]
    assert kernel.run("1 + 1").of_type("execute_result")[0].plain() == "2"


def test_runtime_killed_reply_names_signal(kernel):
    """BUNK-018: a runtime killed by SIGKILL mid-cell replies RuntimeExited naming the signal, not Interrupted."""
    msg_id = kernel.execute('console.log("PID " + process.pid); await new Promise(() => {})')
    kernel.wait_for(lambda: any("PID " in m.content.get("text", "") for m in kernel.messages(msg_id)), "pid printed")
    text = "".join(m.content.get("text", "") for m in kernel.messages(msg_id))
    os.kill(_number_after(text, "PID"), signal.SIGKILL)
    reply = kernel.reply(msg_id)
    assert reply["ename"] == "RuntimeExited", reply
    assert "SIGKILL" in reply["evalue"]


def test_output_before_death_precedes_reply(kernel):
    """BUNK-022: everything written before the runtime died, through console, Bun.write and a child, is published
    before the reply."""
    run = kernel.run(f"""
for (let i = 0; i < {LINES}; i++) console.log("line " + i);
await Bun.write(Bun.stdout, "NATIVE-LAST\\n");
await Bun.$`printf 'CHILD-LAST\\n'`;
process.stderr.write("ERR-LAST\\n");
process.exit(4);
""")
    assert run.reply["ename"] == "RuntimeExited", run.reply
    out = run.stream_text("stdout")
    assert out.count("\nline ") + out.startswith("line ") == LINES
    assert "NATIVE-LAST" in out and "CHILD-LAST" in out
    assert "ERR-LAST" in run.stream_text("stderr")


def test_death_kills_process_group(kernel):
    """BUNK-023: when the runtime dies, the processes in its group die with it."""
    run = kernel.run('const p = Bun.spawn(["sleep", "300"]); console.log("CHILD " + p.pid); process.exit(5)')
    assert run.reply["ename"] == "RuntimeExited", run.reply
    child = _number_after(run.stream_text("stdout"), "CHILD")
    kernel.wait_for(lambda: not alive(child), f"child {child} gone")


# --- P3: restore after death (BUNK-019, BUNK-020, BUNK-021) ---------------------------------------------------------

def _resets(messages):
    return [m for m in messages if m.msg_type == "stream" and (m.metadata.get("cdp_kernel") or {}).get("state_reset")]


def _value(kernel, expr):
    run = kernel.run(f"console.log('@@' + JSON.stringify({expr}))")
    assert run.reply["status"] == "ok", run.reply
    return json.loads(run.stream_text().split("@@")[-1])


def _kill_running_cell(kernel, code):
    """Run `code` (which must print 'PID <pid>' and then wait), SIGKILL the runtime, return the reply."""
    msg_id = kernel.execute(code)
    kernel.wait_for(lambda: any("PID " in m.content.get("text", "") for m in kernel.messages(msg_id)), "pid printed")
    text = "".join(m.content.get("text", "") for m in kernel.messages(msg_id))
    os.kill(_number_after(text, "PID"), signal.SIGKILL)
    return kernel.reply(msg_id)


def test_copy_survives_kill_during_cell(kernel):
    """BUNK-004 BUNK-019: after the runtime is killed mid-cell, the next cell sees the deep-copied bindings of that
    cell's pre-cell checkpoint; the cell's partial changes are gone."""
    assert kernel.run("const data = { a: 1 }; let n = 5").reply["status"] == "ok"
    reply = _kill_running_cell(kernel, 'data.a = 2; n = 6; console.log("PID " + process.pid); await new Promise(() => {})')
    assert reply["ename"] == "RuntimeExited", reply
    assert _value(kernel, "[data.a, n]") == [1, 5]


def test_restore_after_death_idle(kernel):
    """BUNK-020: a runtime that dies while no cell runs is restored from the newest checkpoint: after the failed cell
    (p=2) a later ok cell sets p=3, so restoring post(failed cell), pre(later cell) or older would give 2 or 1."""
    go = kernel.cwd / "go"
    assert kernel.run("let p = 1").reply["status"] == "ok"
    assert kernel.run('p = 2; throw new Error("boom")').reply["status"] == "error"
    pid = kernel.bun_pid()
    armed = kernel.run(f"""
p = 3;
const fs = (await import("node:fs")).default;
setInterval(() => {{ if (fs.existsSync({str(go)!r})) process.exit(7) }}, 5);
""")
    assert armed.reply["status"] == "ok"
    go.write_text("")
    kernel.wait_for(lambda: not alive(pid), f"runtime {pid} gone")
    run = kernel.run("console.log('@@' + JSON.stringify(p))")
    assert json.loads(run.stream_text().split("@@")[-1]) == 3
    resets = _resets(run.messages)
    assert len(resets) == 1 and "p" in resets[0].metadata["cdp_kernel"]["restored"], run.messages
def test_restore_notice_lists_restored_and_lost(kernel):
    """BUNK-021: the first cell after a restore gets one stderr notice, before its code runs, listing the names
    restored and the reference-only names lost with the cell that last assigned them."""
    assert kernel.run("const keep = [1, 2]").reply["status"] == "ok"
    fn_count = kernel.run("const fn = () => 1").reply["execution_count"]
    assert kernel.run("process.exit(9)").reply["ename"] == "RuntimeExited"
    run = kernel.run('console.log("CODE-RAN")')
    resets = _resets(run.messages)
    assert len(resets) == 1, run.messages
    notice = resets[0]
    meta = notice.metadata["cdp_kernel"]
    assert meta["runtime"] == "bun" and meta["reason"] == "exit", meta
    assert "keep" in meta["restored"], meta
    assert {"name": "fn", "cell": fn_count} in meta["lost"], meta
    assert notice.content["name"] == "stderr"
    assert "keep" in notice.content["text"] and "fn" in notice.content["text"]
    code = [m for m in run.messages if m.msg_type == "stream" and "CODE-RAN" in m.content["text"]][0]
    assert notice.seq < code.seq
    assert not _resets(kernel.run("1").messages)


def test_restore_notice_waits_for_non_silent_cell(kernel):
    """BUNK-021: a silent request after a restore does not take the notice; the next non-silent cell gets it."""
    assert kernel.run("const kept = 1").reply["status"] == "ok"
    assert kernel.run("process.exit(9)").reply["ename"] == "RuntimeExited"
    silent_id = kernel.execute("kept", silent=True)
    kernel.idle(silent_id)
    assert not _resets(kernel.messages(silent_id))
    run = kernel.run("kept")
    assert len(_resets(run.messages)) == 1, run.messages
