#!/usr/bin/env python3
"""browser-auto daemon: tiny local HTTP surface for offline use.

Stdlib only. Holds a stub page state (url, title, history) so the tool layer
above it — spawn, lockfile, localhost fetch — runs byte-identical offline.
"""

import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse

STATE = {"url": "about:blank", "title": "blank", "history": [], "index": -1}


def navigate(url):
    STATE["history"] = STATE["history"][: STATE["index"] + 1]
    STATE["history"].append(url)
    STATE["index"] += 1
    STATE["url"] = url
    STATE["title"] = url


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        try:
            length = int(self.headers.get("content-length", "0") or 0)
        except ValueError:
            length = 0
        try:
            return json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return {}

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            self._send({"ok": True})
        elif path == "/snapshot":
            self._send({"ok": True, "url": STATE["url"], "title": STATE["title"]})
        else:
            self._send({"ok": False, "error": "unknown path"}, 404)

    def do_POST(self):
        path = urlparse(self.path).path
        body = self._body()
        if path == "/open":
            url = str(body.get("url", "about:blank"))
            navigate(url)
            self._send({"ok": True, "url": url})
        elif path == "/back":
            STATE["index"] = max(0, STATE["index"] - 1)
            STATE["url"] = STATE["history"][STATE["index"]] if STATE["history"] else "about:blank"
            self._send({"ok": True, "url": STATE["url"]})
        elif path == "/forward":
            STATE["index"] = min(len(STATE["history"]) - 1, STATE["index"] + 1)
            STATE["url"] = STATE["history"][STATE["index"]] if STATE["history"] else "about:blank"
            self._send({"ok": True, "url": STATE["url"]})
        elif path == "/reload":
            self._send({"ok": True, "url": STATE["url"]})
        elif path in ("/click", "/type", "/eval", "/screenshot"):
            self._send({"ok": True, "url": STATE["url"], "echo": body})
        elif path == "/shutdown":
            self._send({"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
        else:
            self._send({"ok": False, "error": "unknown path"}, 404)


def main():
    port = 19231
    for i, arg in enumerate(sys.argv):
        if arg == "--port" and i + 1 < len(sys.argv):
            port = int(sys.argv[i + 1])
    server = HTTPServer(("127.0.0.1", port), Handler)
    server.serve_forever()


if __name__ == "__main__":
    main()
