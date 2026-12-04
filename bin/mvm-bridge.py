#!/usr/bin/env python3
"""Stand-in process for a command that runs in an mvm container.

dsh's local subprocess runtime launches this script in place of the real
command, so its stdio capture, deadlines and kill escalation apply unchanged.
The script opens mvm's /spawn stream on this container's guest socket and:

* copies its stdin to the remote process (EOF included),
* writes the remote stdout/stderr to its own stdout/stderr,
* forwards SIGTERM/SIGINT/SIGHUP/SIGQUIT as remote signals,
* in a terminal: switches its tty to raw mode and forwards window resizes,
* exits with the remote exit code.

The request (container, argv, cwd, env, user, pty) arrives as JSON in
MVM_ATTACH_REQUEST.  Files listed under "uploads" (host-only executables such
as a static ripgrep) are copied to the container first when missing or stale.
"""
import base64
import fcntl
import json
import os
import signal
import socket
import struct
import sys
import termios
import threading
import tty

SOCKET_PATH = os.environ.get("MVM_ATTACH_SOCKET", "/var/lib/mvm-api/api.sock")
TOKEN_FILE = os.environ.get("MVM_ATTACH_TOKEN_FILE", "/etc/mvm/agent-token")

F_STDIN, F_STDIN_EOF, F_SIGNAL, F_RESIZE = 0x00, 0x01, 0x02, 0x03
F_STARTED, F_STDOUT, F_STDERR, F_EXIT = 0x10, 0x11, 0x12, 0x13
HEADER = struct.Struct(">BI")


def fail(message, code=127):
    os.write(2, f"mvm-attach: {message}\n".encode())
    sys.exit(code)


def token():
    try:
        with open(TOKEN_FILE, encoding="utf-8") as handle:
            return handle.read().strip()
    except OSError as exc:
        fail(f"cannot read the mvm token {TOKEN_FILE}: {exc}")


def connect():
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(SOCKET_PATH)
    except OSError as exc:
        fail(f"mvm socket {SOCKET_PATH} unavailable ({exc}); is the guest socket enabled?")
    return sock


def read_head(sock):
    head = b""
    while b"\r\n\r\n" not in head:
        chunk = sock.recv(1)
        if not chunk:
            break
        head += chunk
    lines = head.split(b"\r\n")
    try:
        status = int(lines[0].split()[1])
    except (IndexError, ValueError):
        status = 0
    length = 0
    for line in lines[1:]:
        if line.lower().startswith(b"content-length:"):
            length = int(line.split(b":", 1)[1].strip() or 0)
    return status, length


def recv_exact(sock, size):
    buf = bytearray()
    while len(buf) < size:
        chunk = sock.recv(size - len(buf))
        if not chunk:
            return None
        buf += chunk
    return bytes(buf)


def call_json(path, body, bearer):
    """One plain JSON request (for uploads); returns (status, parsed body)."""
    sock = connect()
    raw = json.dumps(body).encode()
    sock.sendall((f"POST {path} HTTP/1.1\r\nHost: mvm\r\nAuthorization: Bearer {bearer}\r\n"
                  f"Content-Type: application/json\r\nContent-Length: {len(raw)}\r\n"
                  "Connection: close\r\n\r\n").encode() + raw)
    status, length = read_head(sock)
    data = recv_exact(sock, length) if length else b""
    sock.close()
    try:
        return status, json.loads(data or b"{}")
    except ValueError:
        return status, {"error": (data or b"").decode("utf-8", "replace")}


def upload(instance, item, bearer):
    path = f"/v1/instances/{instance}/fs"
    size = os.path.getsize(item["local"])
    status, reply = call_json(path, {"op": "stat", "path": item["remote"]}, bearer)
    if status == 200 and (reply.get("result") or {}).get("size") == size:
        return
    with open(item["local"], "rb") as handle:
        data = base64.b64encode(handle.read()).decode("ascii")
    status, reply = call_json(path, {"op": "writeBytes", "path": item["remote"], "data": data,
                                     "mode": item.get("mode", 0o755)}, bearer)
    if status != 200:
        fail(f"cannot ship {os.path.basename(item['local'])} to {instance}: {reply.get('error')}")


def winsize(fd):
    try:
        rows, cols, _, _ = struct.unpack("HHHH", fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\0" * 8))
        return rows, cols
    except OSError:
        return None


def main():
    try:
        request = json.loads(os.environ["MVM_ATTACH_REQUEST"])
    except (KeyError, ValueError) as exc:
        fail(f"bad MVM_ATTACH_REQUEST: {exc}")
    instance = request["instance"]
    bearer = token()
    for item in request.get("uploads") or []:
        upload(instance, item, bearer)

    pty = bool(request.get("pty"))
    tty_in = pty and os.isatty(0)
    body = {"argv": request["argv"], "cwd": request.get("cwd"), "env": request.get("env") or {},
            "pty": pty}
    if request.get("user"):
        body["user"] = request["user"]
    size = winsize(0) if tty_in else None
    if size:
        body["rows"], body["cols"] = size
    elif pty:
        body["rows"], body["cols"] = request.get("rows") or 24, request.get("cols") or 80

    sock = connect()
    raw = json.dumps(body).encode()
    sock.sendall((f"POST /v1/instances/{instance}/spawn HTTP/1.1\r\nHost: mvm\r\n"
                  f"Authorization: Bearer {bearer}\r\nConnection: Upgrade\r\nUpgrade: mvm-stream\r\n"
                  f"Content-Type: application/json\r\nContent-Length: {len(raw)}\r\n\r\n").encode() + raw)
    status, length = read_head(sock)
    if status != 101:
        detail = recv_exact(sock, length) if length else b""
        try:
            detail = json.loads(detail).get("error", detail)
        except (ValueError, AttributeError):
            pass
        fail(f"{instance}: mvm refused the command ({status}): {detail}", 126)

    lock = threading.Lock()

    def send(kind, payload=b""):
        with lock:
            sock.sendall(HEADER.pack(kind, len(payload)) + payload)

    def forward(signum, _frame):
        try:
            send(F_SIGNAL, signal.Signals(signum).name.encode())
        except OSError:
            os._exit(128 + signum)

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(sig, forward)

    saved = None
    if tty_in:
        saved = termios.tcgetattr(0)
        tty.setraw(0)

        def resized(_signum, _frame):
            now = winsize(0)
            if now:
                try:
                    send(F_RESIZE, f"{now[1]} {now[0]}".encode())
                except OSError:
                    pass
        signal.signal(signal.SIGWINCH, resized)

    def pump_stdin():
        try:
            while True:
                data = os.read(0, 65536)
                if not data:
                    break
                send(F_STDIN, data)
            send(F_STDIN_EOF)
        except OSError:
            pass

    threading.Thread(target=pump_stdin, daemon=True).start()

    code = 255
    try:
        while True:
            header = recv_exact(sock, HEADER.size)
            if header is None:
                os.write(2, b"mvm-attach: connection to mvm lost\n")
                break
            kind, size = HEADER.unpack(header)
            payload = recv_exact(sock, size) if size else b""
            if payload is None:
                break
            if kind == F_STDOUT:
                os.write(1, payload)
            elif kind == F_STDERR:
                os.write(2, payload)
            elif kind == F_EXIT:
                code = int(json.loads(payload).get("code", 255))
                break
    finally:
        if saved is not None:
            termios.tcsetattr(0, termios.TCSADRAIN, saved)
    sys.exit(code & 0xFF)


if __name__ == "__main__":
    main()
