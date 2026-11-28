"""A tiny HTTP fixture server for the offline tests: fixed bodies by path, a
fail-everything switch and a request counter (the Python twin of
test/deno-fixture-server.ts)."""

import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOOPBACK = "127.0.0.1"
STATUS_OK = 200
STATUS_NOT_FOUND = 404
STATUS_UNAVAILABLE = 503
TEXT_TYPE = "text/plain; charset=utf-8"


class FixtureServer:
    def __init__(self, files):
        self.files = dict(files)
        self.failing = False
        self.requests = []
        self._lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                with outer._lock:
                    outer.requests.append(self.path)
                    failing = outer.failing
                body = outer.files.get(self.path)
                if failing:
                    status, payload = STATUS_UNAVAILABLE, b"fixture server is failing every request"
                elif body is None:
                    status, payload = STATUS_NOT_FOUND, f"no fixture for {self.path}".encode()
                else:
                    status, payload = STATUS_OK, body.encode()
                self.send_response(status)
                self.send_header("content-type", TEXT_TYPE)
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        self._server = ThreadingHTTPServer((LOOPBACK, 0), Handler)
        self.origin = f"http://{LOOPBACK}:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def fail_all(self, on):
        with self._lock:
            self.failing = on

    def request_count(self):
        with self._lock:
            return len(self.requests)

    def close(self):
        self._server.shutdown()
        self._server.server_close()
        self._thread.join()
