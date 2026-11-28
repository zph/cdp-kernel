"""BUNK-035: a cell can bind or overwrite web-platform globals the runtime also uses at call time (`const URL`,
`globalThis.setTimeout = undefined`). Imports, display with buffers, comms and later cells must keep working."""

import pytest

HELPER_NAME = "helper.mjs"
HELPER_VALUE = 17
COMM_TARGET = "echo"
FRONTEND_COMM_ID = "front-1"
FRONTEND_BUFFER = b"abc"
OUTBOUND_BUFFER = [1, 2, 3]

OVERWRITES = {
    "const-URL": 'const URL = "https://api.example.invalid"',
    "btoa": "globalThis.btoa = undefined",
    "atob": "globalThis.atob = undefined",
    "setTimeout": "globalThis.setTimeout = undefined",
    "clearTimeout": "globalThis.clearTimeout = undefined",
    "setImmediate": "globalThis.setImmediate = undefined",
    "crypto": "globalThis.crypto = undefined",
    "AbortController": "globalThis.AbortController = undefined",
    "TextEncoder": "globalThis.TextEncoder = undefined",
    "queueMicrotask": "globalThis.queueMicrotask = undefined",
    "structuredClone": "globalThis.structuredClone = undefined",
    "performance": "globalThis.performance = undefined",
}


@pytest.mark.parametrize("code", OVERWRITES.values(), ids=OVERWRITES.keys())
def test_overwritten_web_globals_do_not_break_the_runtime(kernel, code):
    """BUNK-035: after a cell overwrites a web-platform global, a relative import, display with buffers, a comm
    open (both directions, with buffers) and later cells all still work."""
    (kernel.cwd / HELPER_NAME).write_text(f"export const value = {HELPER_VALUE};\n")
    kernel.run(f'jupyter.comm.registerTarget("{COMM_TARGET}", (comm, msg) => comm.send({{ len: msg.buffers[0].length }}))')
    assert kernel.run(code).reply["status"] == "ok"

    imported = kernel.run(f'(await import("./{HELPER_NAME}")).value')
    assert imported.reply["status"] == "ok", imported.reply
    assert imported.of_type("execute_result")[0].plain() == str(HELPER_VALUE)

    shown = kernel.run(f'jupyter.display("display-ok"); jupyter.comm.open("out", {{}}, {{ buffers: [new Uint8Array({OUTBOUND_BUFFER})] }}); 1')
    assert shown.reply["status"] == "ok", shown.reply
    assert any("display-ok" in str(m.content["data"]) for m in shown.of_type("display_data"))
    assert shown.of_type("comm_open"), "comm_open with buffers was not published"

    with kernel._shell_lock:
        msg = kernel.kc.session.msg("comm_open", {"comm_id": FRONTEND_COMM_ID, "target_name": COMM_TARGET, "data": {}})
        kernel.kc.session.send(kernel.kc.shell_channel.socket, msg, buffers=[FRONTEND_BUFFER])
    opened = msg["header"]["msg_id"]
    kernel.idle(opened)
    sent = [m for m in kernel.messages(opened) if m.msg_type == "comm_msg"]
    assert sent and sent[0].content["data"] == {"len": len(FRONTEND_BUFFER)}, kernel.messages(opened)

    assert kernel.run("1 + 1").of_type("execute_result")[0].plain() == "2"
