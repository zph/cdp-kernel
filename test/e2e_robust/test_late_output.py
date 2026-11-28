"""Late output on the Bun kernel: BUNK-026 (and BUNK-031's delivery)."""

LATE_BYTES = 3 * 2**19  # 1.5 MiB, past LATE_OUTPUT_MAX_BYTES


def _late_cell(flag, body):
    return f"""
const fs = (await import("node:fs")).default;
const iv = setInterval(() => {{ if (fs.existsSync({str(flag)!r})) {{ clearInterval(iv); {body} }} }}, 5);
"""


def test_late_output_attributed_and_replayed(kernel):
    """BUNK-026: output a timer writes after its cell replied is published with that cell's parent, and replayed
    at the start of the next cell under a line naming the cell's execution count."""
    flag = kernel.cwd / "go"
    first = kernel.run(_late_cell(flag, 'console.log("late-1")'))
    assert first.reply["status"] == "ok"
    count = first.reply["execution_count"]
    flag.write_text("")
    kernel.wait_for(lambda: any("late-1" in m.content.get("text", "") for m in kernel.messages(first.msg_id)),
                    "late output under its own cell")
    nxt = kernel.run("2")
    replay = "".join(m.content["text"] for m in nxt.of_type("stream"))
    assert f"cell [{count}]" in replay and "late-1" in replay, replay


def test_late_output_cap_reports_dropped(kernel):
    """BUNK-026: at most LATE_OUTPUT_MAX_BYTES are held for the next cell, and the rest is reported as dropped."""
    flag = kernel.cwd / "go"
    first = kernel.run(_late_cell(flag, f'process.stdout.write("z".repeat({LATE_BYTES})); console.log("late-done")'))
    flag.write_text("")
    kernel.wait_for(lambda: any("late-done" in m.content.get("text", "") for m in kernel.messages(first.msg_id)),
                    "late output under its own cell")
    replay = "".join(m.content["text"] for m in kernel.run("2").of_type("stream"))
    assert replay.count("z") <= 2**20
    assert "dropped" in replay, replay[-300:]


REPLAY_HEADER = "after it finished"


UNKNOWN_HEADER = "output from an unknown cell"


def test_comm_handler_output_is_replayed_as_unknown_cell(kernel):
    """BUNK-026: output written while a comm message is handled carries no cell; it is not published under the
    comm request and is replayed at the next cell under a line saying its cell is unknown."""
    kernel.run('jupyter.comm.registerTarget("echo", (comm) => { comm.onMsg(() => console.log("clicked")) })')
    opened = kernel.send_shell("comm_open", {"comm_id": "front-1", "target_name": "echo", "data": {}})
    kernel.idle(opened)
    sent = kernel.send_shell("comm_msg", {"comm_id": "front-1", "data": {}})
    kernel.idle(sent)
    assert not any("clicked" in m.content.get("text", "") for m in kernel.messages(sent)), "published under the comm"
    replay = "".join(m.content["text"] for m in kernel.run("1").of_type("stream"))
    assert UNKNOWN_HEADER in replay and "clicked" in replay, replay


def test_silent_request_output_is_own_and_pipe_output_is_replayed_as_unknown_cell(kernel):
    """BUNK-024 BUNK-026: console.log in a silent request is its own output (under its parent, not replayed); a pipe
    write in it carries no cell and is replayed at the next cell as unknown. A store_history=false request's output
    is a cell's own and is not replayed."""
    silent = kernel.execute('console.log("silent-out"); await Bun.write(Bun.stdout, "silent-pipe\\n")', silent=True)
    kernel.idle(silent)
    assert any("silent-out" in m.content.get("text", "") for m in kernel.messages(silent)), "console.log not under the silent request"
    replay = "".join(m.content["text"] for m in kernel.run("1").of_type("stream"))
    assert UNKNOWN_HEADER in replay and "silent-pipe" in replay and "silent-out" not in replay, replay
    nohistory = kernel.execute('console.log("nohistory-out")', store_history=False)
    kernel.idle(nohistory)
    replay = "".join(m.content["text"] for m in kernel.run("1").of_type("stream"))
    assert "nohistory-out" not in replay and REPLAY_HEADER not in replay, replay


def test_incomplete_utf8_at_cell_end_is_flushed_before_reply(kernel):
    """BUNK-024 BUNK-028: an incomplete UTF-8 sequence at the end of a cell's own output is published, as U+FFFD,
    before that cell's reply, not later as late output."""
    run = kernel.run("process.stdout.write(Buffer.from([0x61, 0xe2, 0x82]))")
    assert run.stream_text("stdout") == "a�", repr(run.stream_text("stdout"))
    replay = "".join(m.content["text"] for m in kernel.run("1").of_type("stream"))
    assert REPLAY_HEADER not in replay, replay


def test_output_before_execute_reply_is_published_once_and_not_replayed(kernel):
    """BUNK-024, BUNK-025, BUNK-026: output a cell's timer writes after the eval returns but before its execute_reply
    is published once under that cell, before the reply, and is not replayed as late output in the next cell."""
    first = kernel.run('setTimeout(() => console.log("tick-early"), 0); 42')
    own = [m for m in first.messages if m.msg_type == "stream" and "tick-early" in m.content["text"]]
    assert len(own) == 1, [m.content for m in own]
    # iopub and shell are separate sockets, so the reply's arrival order is not observable; on iopub the kernel
    # publishes the cell's output, then (after execute_reply) idle.
    idle = [m for m in kernel.messages(first.msg_id)
            if m.msg_type == "status" and m.content["execution_state"] == "idle"][0]
    assert own[0].seq < idle.seq
    replay = "".join(m.content["text"] for m in kernel.run("2").of_type("stream"))
    assert "tick-early" not in replay and REPLAY_HEADER not in replay, replay
