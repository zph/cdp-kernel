"""Client over real ZMQ for the Deno-compat e2e tests (copied from test/e2e_robust/harness.py, plus stdin).

Nothing here orders events with sleeps or asserts on elapsed time. Every wait
polls a condition and gives up after HANG_GUARD_S, which only turns a hang
into a failure.
"""

import itertools
import os
import queue
import re
import signal
import subprocess
import threading
import time
from dataclasses import dataclass, field

# Upper bound on any single wait. It exists so a hang fails the test.
HANG_GUARD_S = 120
POLL_INTERVAL_S = 0.05
PS_COLUMNS = ["ps", "-A", "-o", "pid=,ppid=,lstart="]
PS_START_COLUMNS = ["ps", "-o", "lstart=", "-p"]
PS_STATE_COLUMNS = ["ps", "-o", "stat=", "-p"]
ZOMBIE_STATE = "Z"
ANSI = re.compile(r"\x1b\[[0-9;]*m")


@dataclass
class Msg:
    seq: int
    msg_type: str
    content: dict
    parent_id: str
    channel: str
    metadata: dict = field(default_factory=dict)
    header: dict = field(default_factory=dict)

    def plain(self):
        """text/plain of a result, without the kernel's ANSI colouring."""
        return ANSI.sub("", self.content["data"]["text/plain"])


@dataclass
class Run:
    msg_id: str
    reply: dict
    reply_seq: int
    messages: list = field(default_factory=list)

    def stream_text(self, name="stdout"):
        return "".join(m.content["text"] for m in self.messages if m.msg_type == "stream" and m.content["name"] == name)

    def of_type(self, msg_type):
        return [m for m in self.messages if m.msg_type == msg_type]


def process_tree(root_pid):
    """{pid: start time} for root_pid and every descendant, from one `ps`
    snapshot. The start time identifies the process, so a reused pid is not
    mistaken for it later."""
    out = subprocess.run(PS_COLUMNS, check=True, capture_output=True, text=True).stdout
    children, started = {}, {}
    for line in out.splitlines():
        pid, ppid, begun = line.split(None, 2)
        children.setdefault(int(ppid), []).append(int(pid))
        started[int(pid)] = begun
    found, stack = {}, [root_pid]
    while stack:
        pid = stack.pop()
        if pid in started:
            found[pid] = started[pid]
        stack.extend(children.get(pid, []))
    return found


def start_time(pid):
    return subprocess.run(PS_START_COLUMNS + [str(pid)], capture_output=True, text=True).stdout.strip()


def alive(pid):
    """True for a running process; false for a gone one or a zombie."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    state = subprocess.run(PS_STATE_COLUMNS + [str(pid)], capture_output=True, text=True).stdout.strip()
    return bool(state) and not state.startswith(ZOMBIE_STATE)


def kill_pids(snapshot):
    """SIGKILL the processes in a process_tree snapshot that are still the
    same process. Nothing else is touched."""
    for pid, begun in snapshot.items():
        if alive(pid) and start_time(pid) == begun:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


class Client:
    """One pump thread owns each channel's receives; shell sends and shell
    receives share a lock because zmq sockets are not thread-safe. The
    control and stdin channels are not used here, so they need no owner."""

    def __init__(self, km, kc):
        self.km = km
        self.kc = kc
        self._cond = threading.Condition()
        self._shell_lock = threading.Lock()
        # The stdin socket is owned by its pump thread alone: replies queue here and the pump sends them.
        self._stdin_out = queue.Queue()
        self._msgs = []
        self._replies = {}
        self._pump_error = None
        self._seq = itertools.count()
        self._stop = threading.Event()
        self._pumps = [
            threading.Thread(target=self._pump, args=("iopub", kc.get_iopub_msg, None), daemon=True),
            threading.Thread(target=self._pump, args=("shell", kc.get_shell_msg, self._shell_lock), daemon=True),
            threading.Thread(target=self._pump, args=("stdin", kc.get_stdin_msg, None, self._stdin_out), daemon=True),
        ]
        for t in self._pumps:
            t.start()

    def _pump(self, channel, getter, lock, outbox=None):
        try:
            while not self._stop.is_set():
                while outbox is not None and not outbox.empty():
                    answer, request_header = outbox.get_nowait()
                    # Deno's kernel ignores a reply whose parent is not the input_request.
                    reply = self.kc.session.msg("input_reply", {"value": answer, "status": "ok"}, parent={"header": request_header})
                    self.kc.session.send(self.kc.stdin_channel.socket, reply)
                try:
                    if lock is None:
                        raw = getter(timeout=POLL_INTERVAL_S)
                    else:
                        with lock:
                            raw = getter(timeout=POLL_INTERVAL_S)
                except queue.Empty:
                    continue
                parent = raw["parent_header"].get("msg_id", "")
                with self._cond:
                    msg = Msg(next(self._seq), raw["msg_type"], raw["content"], parent, channel, raw.get("metadata") or {}, raw["header"])
                    self._msgs.append(msg)
                    if channel == "shell":
                        self._replies[parent] = msg
                    self._cond.notify_all()
        except BaseException as exc:
            with self._cond:
                if not self._stop.is_set():
                    self._pump_error = exc
                self._cond.notify_all()

    def close(self):
        self._stop.set()
        for t in self._pumps:
            t.join(timeout=HANG_GUARD_S)

    def _check_pump(self):
        if self._pump_error is not None:
            raise RuntimeError(f"{type(self._pump_error).__name__} in the message pump: {self._pump_error}") from self._pump_error

    def messages(self, msg_id=None):
        """Every message in arrival order, shell replies included (channel "shell")."""
        with self._cond:
            self._check_pump()
            return [m for m in self._msgs if msg_id is None or m.parent_id == msg_id]

    def wait_for(self, pred, what="condition"):
        """Block until pred() is true, re-checked whenever a message arrives."""
        deadline = time.monotonic() + HANG_GUARD_S
        with self._cond:
            while True:
                self._check_pump()
                if pred():
                    return
                left = deadline - time.monotonic()
                if left <= 0:
                    raise TimeoutError(f"hang guard: {what}")
                self._cond.wait(timeout=min(left, POLL_INTERVAL_S))

    def execute(self, code, **kwargs):
        with self._shell_lock:
            return self.kc.execute(code, **kwargs)

    def send_shell(self, msg_type, content):
        """Send any shell request (e.g. comm_msg); returns its msg_id."""
        with self._shell_lock:
            msg = self.kc.session.msg(msg_type, content)
            self.kc.session.send(self.kc.shell_channel.socket, msg)
            return msg["header"]["msg_id"]

    def idle(self, msg_id):
        """Block until the kernel goes idle for msg_id."""
        self.wait_for(lambda: self._idle(msg_id), f"idle for {msg_id}")

    def _idle(self, msg_id):
        return any(m.parent_id == msg_id and m.msg_type == "status" and m.content["execution_state"] == "idle"
                   for m in self._msgs)

    def reply(self, msg_id):
        self.wait_for(lambda: msg_id in self._replies, f"execute_reply for {msg_id}")
        with self._cond:
            return self._replies[msg_id].content

    def run(self, code, **kwargs):
        """Execute and collect everything until the reply and idle arrive."""
        msg_id = self.execute(code, **kwargs)
        self.wait_for(lambda: msg_id in self._replies and self._idle(msg_id), f"idle for {code!r}")
        with self._cond:
            msgs = [m for m in self._msgs
                    if m.parent_id == msg_id and m.channel == "iopub" and m.msg_type not in ("status", "execute_input")]
            reply = self._replies[msg_id]
            return Run(msg_id, reply.content, reply.seq, msgs)

    def run_with_input(self, code, answers, allow_stdin=True):
        """Execute `code`, answering each input_request in turn from `answers`
        (strings). Returns (Run, [input_request contents])."""
        msg_id = self.execute(code, allow_stdin=allow_stdin)
        requests = []
        for answer in answers:
            n = len(requests) + 1
            self.wait_for(lambda: sum(1 for m in self._msgs if m.channel == "stdin" and m.parent_id == msg_id) >= n,
                          f"input_request {n} for {code!r}")
            with self._cond:
                asked = [m for m in self._msgs if m.channel == "stdin" and m.parent_id == msg_id]
            self._stdin_out.put((answer, asked[n - 1].header))
        self.wait_for(lambda: msg_id in self._replies and self._idle(msg_id), f"idle for {code!r}")
        with self._cond:
            msgs = [m for m in self._msgs
                    if m.parent_id == msg_id and m.channel == "iopub" and m.msg_type not in ("status", "execute_input")]
            reply = self._replies[msg_id]
            requests = [m.content for m in self._msgs if m.channel == "stdin" and m.parent_id == msg_id]
            return Run(msg_id, reply.content, reply.seq, msgs), requests

    def wait_file(self, path):
        self.wait_for(lambda: os.path.exists(path), f"file {path}")

    def interrupt(self):
        self.km.interrupt_kernel()

    def bun_pid(self):
        """The runtime's pid, as the runtime reports it."""
        out = self.run("process.pid").of_type("execute_result")
        return int(out[0].plain())
