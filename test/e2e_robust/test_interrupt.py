"""Interrupt on the Bun kernel: BUNK-037, BUNK-038, BUNK-039."""

import os
import re
import signal

from harness import alive

INTERRUPTED = "Interrupted"


def _state_reset_for_interrupt(kernel):
    """The runtime was stopped for an interrupt: its exit note (runtime_exited) or the restore notice (state_reset,
    BUNK-021) says so with reason interrupt."""
    def stopped(meta):
        return (meta.get("state_reset") or meta.get("runtime_exited")) and meta.get("reason") == "interrupt"
    return any(stopped(m.metadata.get("cdp_kernel", {})) for m in kernel.messages())


def test_interrupt_sigints_descendants_not_runtime(kernel):
    """BUNK-037: an interrupt sends SIGINT to the runtime's descendants, not the runtime. Allowed outcomes (S8):
    the runtime keeps running, or it is stopped and reported with reason interrupt."""
    pid = kernel.bun_pid()
    ready, got = kernel.cwd / "ready", kernel.cwd / "got-int"
    msg_id = kernel.execute(f"""
await Bun.$`sh -c ${{'trap "echo got > {got}; exit 0" INT; echo ready > {ready}; while :; do sleep 0.05; done'}}`.nothrow();
""")
    kernel.wait_file(ready)
    kernel.interrupt()
    kernel.wait_file(got)
    assert kernel.reply(msg_id)["status"] == "error"
    assert kernel.bun_pid() == pid or _state_reset_for_interrupt(kernel)


def test_interrupt_awaiting_cell_then_late_output(kernel):
    """BUNK-038: an awaiting cell completes as Interrupted; what its code writes afterwards is published under its
    parent and replayed at the start of the next cell."""
    first = kernel.execute('console.log("started"); await new Promise((r) => { globalThis.resume = r }); console.log("after-interrupt")')
    kernel.wait_for(lambda: any("started" in m.content.get("text", "") for m in kernel.messages(first)), "started")
    kernel.interrupt()
    reply = kernel.reply(first)
    assert reply["ename"] == INTERRUPTED, reply
    kernel.run("globalThis.resume()")
    kernel.wait_for(lambda: any("after-interrupt" in m.content.get("text", "") for m in kernel.messages(first)),
                    "late output under the interrupted cell")
    replay = "".join(m.content["text"] for m in kernel.run("1").of_type("stream"))
    assert "after-interrupt" in replay and re.search(r"cell \[\d+\]", replay), replay


def test_busy_interrupt_kills_group_and_recovers(kernel):
    """BUNK-039: a cell still busy after INTERRUPT_GRACE_MS: the runtime's group is killed, the cell completes as
    Interrupted with reason interrupt, and the next cell runs on a new runtime."""
    msg_id = kernel.execute('const p = Bun.spawn(["sleep", "300"]); console.log("CHILD " + p.pid); while (true) {}')
    kernel.wait_for(lambda: any("CHILD " in m.content.get("text", "") for m in kernel.messages(msg_id)), "child started")
    child = int(re.search(r"CHILD (\d+)", "".join(m.content.get("text", "") for m in kernel.messages(msg_id))).group(1))
    kernel.interrupt()
    assert kernel.reply(msg_id)["ename"] == INTERRUPTED
    kernel.wait_for(lambda: not alive(child), f"child {child} gone")
    # The exit note may trail the reply (separate sockets); the restore notice is guaranteed before the next
    # cell's code runs (BUNK-021), so check after it.
    assert kernel.run("1 + 1").of_type("execute_result")[0].plain() == "2"
    assert _state_reset_for_interrupt(kernel)


def test_interrupt_sigints_grandchildren(kernel):
    """BUNK-037: SIGINT reaches every descendant: a grandchild under an intermediate shell gets it too."""
    ready, got = kernel.cwd / "ready", kernel.cwd / "got-int"
    inner, outer = kernel.cwd / "inner.sh", kernel.cwd / "outer.sh"
    inner.write_text(f'trap "echo got > {got}; exit 0" INT\necho ready > {ready}\nwhile :; do sleep 0.05; done\n')
    outer.write_text(f"sh {inner}\ntrue\n")
    msg_id = kernel.execute(f"await Bun.$`sh {outer}`.nothrow()")
    kernel.wait_file(ready)
    kernel.interrupt()
    kernel.wait_file(got)
    assert kernel.reply(msg_id)["status"] == "error"


def test_interrupt_while_idle_with_busy_runtime_recovers(kernel):
    """BUNK-039: an interrupt while no cell runs but the runtime is busy in a timer kills its group and recovers."""
    go, busy = kernel.cwd / "go", kernel.cwd / "busy"
    # The timer goes busy only once the test says so, after the cell has fully finished.
    first = kernel.run(f"""
const fs = (await import("node:fs")).default;
const iv = setInterval(() => {{
  if (!fs.existsSync({str(go)!r})) return;
  clearInterval(iv); fs.writeFileSync({str(busy)!r}, ""); while (true) {{}}
}}, 5);
""")
    assert first.reply["status"] == "ok"
    go.write_text("")
    kernel.wait_file(busy)
    kernel.interrupt()
    kernel.wait_for(lambda: _state_reset_for_interrupt(kernel), "runtime stopped for the interrupt")
    assert kernel.run("1 + 1").of_type("execute_result")[0].plain() == "2"


def test_busy_timer_during_broadcast_then_interrupt(kernel):
    """BUNK-018, BUNK-039: the cell finished, then a timer made the runtime busy before the host's broadcast was
    answered. The interrupt's kill ends the cell as Interrupted, never as a KernelError naming exit code null."""
    flag = kernel.cwd / "spinning"
    code = (f'const fsx = await import("node:fs"); setTimeout(() => {{ fsx.writeFileSync({str(flag)!r}, "1"); '
            'while (true) {} }, 0); ({ toString() { return "x" } })')
    msg_id = kernel.execute(code)
    kernel.wait_file(flag)
    kernel.interrupt()
    reply = kernel.reply(msg_id)
    assert reply["status"] == "error"
    assert reply["ename"] == INTERRUPTED, reply



def _start_earlier_child(kernel):
    """Cell 1: an unref'd, long-lived child (a stand-in for a port-forward); returns its pid."""
    run = kernel.run('const p = Bun.spawn(["sleep", "300"]); p.unref(); console.log("EARLIER " + p.pid)')
    return int(re.search(r"EARLIER (\d+)", "".join(m.content.get("text", "") for m in run.of_type("stream"))).group(1))


def _kill(pid):
    """Ends a child by its own pid; one already gone is fine."""
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def _run_trapping_child(kernel):
    """Cell 2: a child that records SIGINT in `got-int`; returns (msg_id, got)."""
    got, ready = kernel.cwd / "got-int", kernel.cwd / "ready"
    msg_id = kernel.execute(f"""
await Bun.$`sh -c ${{'trap "echo got > {got}; exit 0" INT; echo ready > {ready}; while :; do sleep 0.05; done'}}`.nothrow();
""")
    kernel.wait_file(ready)
    return msg_id, got


def test_BUNK_037_earlier_cell_child_survives_later_interrupt(kernel):
    """BUNK-037: SIGINT goes only to what the interrupted cell started: a child an earlier cell left running
    (a port-forward, say) is not signalled."""
    earlier = _start_earlier_child(kernel)
    try:
        msg_id, got = _run_trapping_child(kernel)
        kernel.interrupt()
        kernel.wait_file(got)  # cell 2's child got SIGINT and exited
        assert kernel.reply(msg_id)["status"] == "error"
        assert alive(earlier), f"the earlier cell's child {earlier} was interrupted"
        assert kernel.run(f"process.kill({earlier}, 0)").of_type("execute_result")[0].plain() == "true"
    finally:
        _kill(earlier)


def test_BUNK_037_interrupted_cell_child_gets_sigint(kernel):
    """BUNK-037: a child the interrupted cell started gets SIGINT even when an earlier cell's child exists."""
    earlier = _start_earlier_child(kernel)
    try:
        msg_id, got = _run_trapping_child(kernel)
        kernel.interrupt()
        kernel.wait_file(got)
        assert kernel.reply(msg_id)["status"] == "error"
    finally:
        _kill(earlier)
