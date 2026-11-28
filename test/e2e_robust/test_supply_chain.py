"""Supply chain on the Bun kernel: BUNK-040."""

import http.server
import threading

PACKAGE = "left-pad-cdpk-probe"


class _CountingRegistry(http.server.BaseHTTPRequestHandler):
    hits = 0
    lock = threading.Lock()

    def do_GET(self):  # noqa: N802 (http.server API)
        with _CountingRegistry.lock:
            _CountingRegistry.hits += 1
        self.send_response(404)
        self.end_headers()

    def log_message(self, *args):
        pass


def test_no_auto_install(kernel):
    """BUNK-040: even with a notebook bunfig.toml that forces auto-install, importing a package that isn't
    installed fails naming it, and Bun asks no registry for it."""
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _CountingRegistry)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        # Bun starts on the first cell, so the bunfig written now is the one it reads.
        (kernel.cwd / "bunfig.toml").write_text(
            f'[install]\nauto = "force"\nregistry = "http://127.0.0.1:{server.server_address[1]}/"\n')
        run = kernel.run(f'import pad from "{PACKAGE}"')
        assert run.reply["status"] == "error", run.reply
        assert PACKAGE in run.reply["evalue"] + "".join(run.reply.get("traceback", []))
        with _CountingRegistry.lock:
            assert _CountingRegistry.hits == 0
    finally:
        server.shutdown()
        server.server_close()
