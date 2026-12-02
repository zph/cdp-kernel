"""DENOC-011: a Deno.Command child stays in the cell's process group, so an
interrupt reaches it, and it does not outlive a runtime that died."""

import os
import signal

from conftest import COMPAT_KERNEL, eval_json, single_kernel
from deno_harness import alive, kill_pids, start_time

PID_FILE = "child.pid"
SIGINT_MARK = "got-sigint"
# The child records its own pid (no race with the parent's report), traps SIGINT to leave a mark, then idles.
CHILD_SCRIPT = f'echo $$ > {PID_FILE}.tmp && mv {PID_FILE}.tmp {PID_FILE}; trap \'echo int > {SIGINT_MARK}; exit 0\' INT; while true; do sleep 1; done'


def read_pid(client):
    path = client.cwd / PID_FILE
    client.wait_file(str(path))
    return int(path.read_text().strip())


def test_DENOC_011_interrupt_reaches_child(data_dir):
    with single_kernel(data_dir, COMPAT_KERNEL) as client:
        child_pid = None
        try:
            code = (f'const child = new Deno.Command("sh", {{args: ["-c", {CHILD_SCRIPT!r}]}}).spawn();\n'
                    "await child.status;")
            msg_id = client.execute(code)
            child_pid = read_pid(client)
            client.interrupt()
            client.wait_for(lambda: msg_id in client._replies, "execute_reply after interrupt")
            client.wait_for(lambda: not alive(child_pid), f"child {child_pid} to end after the interrupt")
            assert (client.cwd / SIGINT_MARK).exists(), "the child did not receive SIGINT"
            after = client.run("1 + 1")
            assert after.reply["status"] == "ok"
        finally:
            if child_pid is not None:
                kill_pids({child_pid: start_time(child_pid)})


def test_DENOC_011_runtime_death_kills_child(data_dir):
    with single_kernel(data_dir, COMPAT_KERNEL) as client:
        child_pid = None
        try:
            code = (f'new Deno.Command("sh", {{args: ["-c", {CHILD_SCRIPT!r}]}}).spawn();')
            assert client.run(code).reply["status"] == "ok"
            child_pid = read_pid(client)
            assert alive(child_pid)
            runtime_pid = eval_json(client, "process.pid")
            os.kill(runtime_pid, signal.SIGKILL)
            client.wait_for(lambda: not alive(child_pid), f"child {child_pid} to be gone after the runtime died")
        finally:
            if child_pid is not None:
                kill_pids({child_pid: start_time(child_pid)})
