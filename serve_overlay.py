"""Serve the Web Monitor and share its latest readings with OBS on localhost."""

import argparse
import json
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from pathlib import Path


WEB_DIR = Path(__file__).resolve().parent / "web"
API = "/api/overlay"
MAX_SNAPSHOT_BYTES = 8192
OFFLINE = b'{"status":"offline","sample":null,"diode":null,"hasDiode":null}'
SNAPSHOT_TTL = 75


def is_number(value):
    return type(value) in (int, float) and float("-inf") < value < float("inf")


def valid_pin(pin):
    return (
        isinstance(pin, dict)
        and all(isinstance(pin.get(key), str) for key in ("pin", "signal", "verdict"))
        and is_number(pin.get("voltageV"))
        and isinstance(pin.get("good"), bool)
        and isinstance(pin.get("overLimit"), bool)
    )


def valid_snapshot(snapshot):
    if not isinstance(snapshot, dict) or set(snapshot) != {"status", "sample", "diode", "hasDiode"}:
        return False
    if snapshot["status"] not in ("disconnected", "waiting", "live"):
        return False
    if snapshot["hasDiode"] is not None and not isinstance(snapshot["hasDiode"], bool):
        return False

    sample = snapshot["sample"]
    if sample is not None and (
        not isinstance(sample, dict)
        or not all(is_number(sample.get(key)) for key in ("voltageV", "currentA", "powerW", "timestamp"))
    ):
        return False

    diode = snapshot["diode"]
    return diode is None or (
        isinstance(diode, dict)
        and all(isinstance(diode.get(key), str) for key in ("state", "kind", "detected", "portMode"))
        and isinstance(diode.get("pins"), list)
        and len(diode["pins"]) <= 17
        and all(valid_pin(pin) for pin in diode["pins"])
    )


class OverlayHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def is_local_host(self):
        port = self.server.server_port
        hosts = ("127.0.0.1", "localhost")
        authorities = tuple(f"{host}:{port}" for host in hosts)
        return self.headers.get("Host", "").lower() in (authorities + hosts if port == 80 else authorities)

    def is_api(self):
        return self.path.partition("?")[0] == API

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_head(self):
        if not self.is_local_host():
            self.send_error(403)
            return None
        if not self.is_api():
            return super().send_head()

        updated, snapshot = self.server.snapshot
        if time.monotonic() - updated >= SNAPSHOT_TTL:
            snapshot = OFFLINE
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(snapshot)))
        self.end_headers()
        return BytesIO(snapshot)

    def do_POST(self):
        if not self.is_local_host() or self.headers.get("Origin") != f"http://{self.headers['Host'].lower()}":
            self.send_error(403)
            return
        if not self.is_api():
            self.send_error(404)
            return
        if self.headers.get_content_type() != "application/json":
            self.send_error(415)
            return
        try:
            size = int(self.headers.get("Content-Length", ""))
        except ValueError:
            self.send_error(411)
            return
        if not 0 < size <= MAX_SNAPSHOT_BYTES:
            self.send_error(413)
            return
        try:
            snapshot = json.loads(self.rfile.read(size))
            if not valid_snapshot(snapshot):
                raise ValueError("invalid snapshot")
            encoded = json.dumps(snapshot, allow_nan=False).encode("utf-8")
            self.server.snapshot = (time.monotonic(), encoded)
        except (ValueError, RecursionError):
            self.send_error(400)
            return
        self.send_response(204)
        self.end_headers()

    def log_request(self, code="-", size="-"):
        if not self.is_api():
            super().log_request(code, size)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765, help="HTTP port (default: 8765)")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("--port must be between 0 and 65535")

    with ThreadingHTTPServer(("127.0.0.1", args.port), OverlayHandler) as server:
        server.snapshot = (0, OFFLINE)
        url = f"http://127.0.0.1:{server.server_port}"
        print(f"Web Monitor: {url}/?obs=1")
        print(f"OBS power:   {url}/overlay.html?obs=1")
        print(f"OBS pins:    {url}/overlay.html?obs=1&view=pins")
        print("Add &view=both for both panels or &graph=0 to hide the graph.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
