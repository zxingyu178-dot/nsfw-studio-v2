"""Read-only synthetic API for the compiled Studio review frontend."""
import argparse
import json
import mimetypes
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1] / "frontend" / "dist"
EMPTY = {"items": [], "total": 0, "page": 1, "page_size": 24, "has_next": False}
STOPPED = {"state": "STOPPED", "online": False}
FIXTURES = {
    "health": {"status": "ok"},
    "queue": {"running": None, "queued": [], "paused": [], "interrupted": [],
              "worker": {"running": True, "queue_paused": False}},
    "jobs": EMPTY, "engine/status": {"online": False}, "engine/runtime": STOPPED,
    "engine/models": {"checkpoints": [], "loras": []}, "modules": [],
    "images": EMPTY, "images/job-groups": EMPTY, "images/recent-production": {"total": 0},
    "images/stats": {"total": 0, "new": 0, "keep": 0, "reject": 0, "archived": 0, "favorites": 0},
    "images/series": [], "images/models": [], "images/job-sources": [],
    "prompts": EMPTY, "history": EMPTY, "recipes": EMPTY, "assets": EMPTY,
    "mobile-review/runtime": STOPPED, "mobile-review/devices": [],
}

def handler_factory(simulate_images_error):
    lock = Lock()
    class Handler(BaseHTTPRequestHandler):
        def respond(self, status, kind, data):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "connect-src 'self'; form-action 'none'")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            nonlocal simulate_images_error
            path = urlsplit(self.path).path
            if path == "/api/v1/events/jobs":
                self.respond(200, "text/event-stream", b"retry: 10000\n\n")
                return
            if path.startswith("/api/"):
                name = path.removeprefix("/api/v1/")
                with lock:
                    fail = name == "images" and simulate_images_error
                    if fail:
                        simulate_images_error = False
                fixture = FIXTURES.get(name)
                if fail:
                    self.respond(503, "application/json", b'{"detail":"Synthetic image API failure"}')
                elif fixture is None:
                    self.respond(404, "application/json", b'{"detail":"This endpoint has no review fixture"}')
                else:
                    self.respond(200, "application/json", json.dumps(fixture).encode())
                return
            target = ROOT / "index.html"
            if path.startswith("/assets/"):
                asset = path.rsplit("/", 1)[1]
                if asset in {"", ".", ".."} or "\\" in asset:
                    self.respond(404, "text/plain", b"Asset unavailable")
                    return
                target = ROOT / "assets" / asset
            if not target.is_file():
                self.respond(404, "text/plain", b"Asset unavailable")
                return
            self.respond(200, mimetypes.guess_type(target)[0] or "application/octet-stream", target.read_bytes())

        def do_POST(self):
            self.respond(405, "application/json", b'{"detail":"This review server is read-only"}')
        do_PATCH = do_POST
        do_PUT = do_POST
        do_DELETE = do_POST

    return Handler

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--simulate-images-error", action="store_true", help="Fail the first synthetic image-list request")
    args = parser.parse_args()
    if not (ROOT / "index.html").is_file():
        parser.exit(1, "Build the frontend first with npm ci and npm run build.\n")
    with ThreadingHTTPServer(("127.0.0.1", 0), handler_factory(args.simulate_images_error)) as server:
        print(f"Review preview: http://127.0.0.1:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass

if __name__ == "__main__":
    main()
