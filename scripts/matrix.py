"""Minimal Matrix client for the loopback lab. No redirects, token files or request logs."""

import http.client
import json
from pathlib import Path
import re
import socket
import ssl
import subprocess
import time
from contextlib import contextmanager
from urllib.parse import quote

DATA = Path(__file__).resolve().parents[1] / ".local"
SERVER = "disco.test"
OPERATOR = "steward"
BASE = "/_matrix/client/v3"


class MatrixError(Exception):
    def __init__(self, status, code):
        self.status = status
        self.code = code
        super().__init__(f"Matrix HTTP {status} ({code})")


def mas(*args):
    """Never echo output. mas-cli writes issued credentials to its log stream."""
    bundled = DATA / "bin" / "kubectl"
    kubectl = str(bundled) if bundled.is_file() else "kubectl"
    cmd = [kubectl, "--kubeconfig", str(DATA / "kubeconfig"), "--context", "k3d-disco-lab",
           "-n", "disco", "exec", "deploy/disco-matrix-authentication-service",
           "-c", "matrix-authentication-service", "--", "mas-cli", "manage", *args]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                       text=True, timeout=45)
    result = re.sub(r"\x1b\[[0-9;]*m", "", p.stdout)
    if p.returncode:
        if args[0] == "register-user" and "User already exists" in result:
            return ""
        raise RuntimeError(f"mas-cli {args[0]} failed (exit {p.returncode})")
    return result


def issue(kind, *args):
    raw = mas("issue-" + kind, *args)
    marker = "Compatibility token issued" if kind == "compatibility-token" else "Created user registration token"
    match = re.search(re.escape(marker) + r":\s*([^\s\"',}]+)", raw)
    if not match:
        raise RuntimeError(f"Cannot parse mas-cli {kind} output")
    return match.group(1)


def register(name):
    # Management and test identities deliberately have no reusable password.
    mas("register-user", "--yes", "--no-admin", name)


def registration_code():
    return issue("user-registration-token", "--usage-limit", "1", "--expires-in", "86400")


class LabConnection(http.client.HTTPSConnection):
    def connect(self):
        sock = socket.create_connection(("127.0.0.1", 443), timeout=self.timeout)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class Client:
    def __init__(self, name, token):
        self.mxid = f"@{name}:{SERVER}"
        self.token = token
        self.tls = ssl.create_default_context(cafile=str(DATA / "ca.crt"))

    def call(self, method, path, body=None, *, base=BASE):
        headers = {"Authorization": "Bearer " + self.token}
        if isinstance(body, bytes):
            headers["Content-Type"] = "application/octet-stream"
        elif body is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        for attempt in range(6):
            conn = LabConnection("matrix." + SERVER, context=self.tls, timeout=30)
            try:
                conn.request(method, base + path, body, headers)
                response = conn.getresponse()
                raw = response.read()
                try:
                    obj = json.loads(raw)
                except ValueError:
                    raise MatrixError(response.status, "unexpected response") from None
                if 200 <= response.status < 300:
                    return obj
                if response.status != 429 or attempt == 5:
                    raise MatrixError(response.status, obj.get("errcode", "unknown"))
                wait = float(response.getheader("Retry-After") or obj.get("retry_after_ms", 1000) / 1000)
            finally:
                conn.close()
            time.sleep(min(30, max(1, wait + 0.2)))

    def state(self, room):
        events = self.call("GET", f"/rooms/{quote(room, safe='')}/state")
        return {(e["type"], e["state_key"]): e for e in events}


@contextmanager
def session(name):
    client = Client(name, issue("compatibility-token", name))
    try:
        for attempt in range(8):
            try:
                who = client.call("GET", "/account/whoami")
                break
            except MatrixError as exc:
                if exc.status not in {401, 403} or attempt == 7:
                    raise
                time.sleep(1)
        if who["user_id"] != client.mxid:
            raise RuntimeError("Unexpected Matrix user")
        yield client
    finally:
        client.call("POST", "/logout", {})
