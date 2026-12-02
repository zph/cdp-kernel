"""A cell that interferes with the runtime by accident (spies on node:fs, calls kernel internals, writes to
fd 3) must not stall the kernel, see the marker nonce, or forge output. BUNK-027 and BUNK-035."""



def test_patched_fs_writesync_sees_no_markers_and_output_survives(kernel):
    """BUNK-027 BUNK-035: a cell that wraps fs.writeSync sees none of the kernel's markers or messages, and
    later pipe output, child output and console output all still arrive."""
    run = kernel.run("""
const fs = (await import("node:fs")).default;
const original = fs.writeSync;
globalThis.spied = [];
fs.writeSync = function (fd, data, ...rest) {
  globalThis.spied.push(typeof data === "string" ? data : Buffer.from(data).toString("latin1"));
  return original.call(this, fd, data, ...rest);
};
console.log("t");
jupyter.display("d");
""")
    assert run.reply["status"] == "ok", run.reply
    leaked = kernel.run('globalThis.spied.filter((s) => s.includes("\\x1b[cdpk:") || s.includes("barrier")).length')
    assert leaked.of_type("execute_result")[0].plain() == "0"
    after = kernel.run("""
await Bun.write(Bun.stdout, "PIPE-AFTER\\n");
await Bun.$`echo CHILD-AFTER`;
console.log("LOG-AFTER");
""")
    out = after.stream_text("stdout")
    for piece in ("PIPE-AFTER", "CHILD-AFTER", "LOG-AFTER"):
        assert piece in out, (piece, out)


def test_kernel_internals_called_by_a_cell_do_not_wedge_it(kernel):
    """BUNK-027: calling what is left of globalThis.__cdpk (hello, barrier, flushStreams) neither stalls the cell
    nor lets the cell pick the marker nonce."""
    run = kernel.run("""
const k = globalThis.__cdpk ?? {};
for (const name of ["hello", "barrier", "flushStreams"]) {
  try { k[name]?.("deadbeefdeadbeef"); } catch {}
  try { k[name]?.(true); } catch {}
}
41 + 1
""")
    assert run.reply["status"] == "ok", run.reply
    assert run.of_type("execute_result")[0].plain() == "42"
    nxt = kernel.run('await Bun.write(Bun.stdout, "x\\x1b[cdpk:deadbeefdeadbeef:999m]\\x1by\\n"); console.log("next-ok")')
    out = nxt.stream_text("stdout")
    assert "next-ok" in out and "y" in out, out


def test_forged_fd3_frames_neither_stall_nor_publish(kernel):
    """BUNK-027: stream and iopub frames written straight to fd 3 by a cell are dropped: no stall, no forged
    output."""
    run = kernel.run(r"""
const fs = (await import("node:fs")).default;
fs.writeSync(3, '{"kind":"stream","name":"stdout","text":"FORGED-HIGH\\n","barrier":999999}\n');
fs.writeSync(3, '{"kind":"stream","name":"stdout","text":"FORGED-LOW\\n","barrier":1}\n');
fs.writeSync(3, '{"kind":"iopub","msg_type":"stream","content":{"name":"stdout","text":"FORGED-IOPUB\\n"},"metadata":{},"buffers":[],"barrier":2}\n');
console.log("real");
""")
    assert run.reply["status"] == "ok", run.reply
    assert kernel.run("1 + 1").of_type("execute_result")[0].plain() == "2"
    text = "".join(m.content["text"] for m in kernel.messages() if m.msg_type == "stream")
    assert "real" in text
    for forged in ("FORGED-HIGH", "FORGED-LOW", "FORGED-IOPUB"):
        assert forged not in text, forged
