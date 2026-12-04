"""Exercise the shipped patient and clinician TLS proxy with synthetic requests."""

import base64
import http.client
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest


@contextmanager
def _connection(context, port, host):
    with (
        socket.create_connection(("127.0.0.1", port), timeout=5) as tcp,
        context.wrap_socket(tcp, server_hostname=host) as connection,
    ):
        yield connection


def test_both_vhosts_stream_voice_and_omit_private_paths_from_retained_logs(tmp_path):
    nginx = os.environ.get("MINDPATTERN_TEST_NGINX") or shutil.which("nginx")
    if not nginx:
        pytest.skip("set MINDPATTERN_TEST_NGINX to nginx with HTTP/2 and TLS support")
    source = (
        Path(__file__).resolve().parents[2] / "deploy/nginx/mindpattern.conf.example"
    )
    upstream_started = threading.Event()
    received = []
    body = json.dumps(
        {
            "audio_b64": base64.b64encode(b"synthetic recording" * 4096).decode(),
            "duration_seconds": 8,
            "mime": "audio/webm",
        }
    ).encode()

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            size = int(self.headers["Content-Length"])
            first = self.rfile.read(1024)
            upstream_started.set()
            received.append(
                (
                    self.headers["Host"],
                    self.path,
                    first + self.rfile.read(size - len(first)),
                )
            )
            self.send_response(200)
            self.end_headers()

        def do_GET(self):
            self.send_error(404)

    logdir = tmp_path / "logs"
    logdir.mkdir()
    cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
    hosts = ("app.example.com", "portal.example.com")
    ca, ca_key, request = (tmp_path / name for name in ("ca.pem", "ca.key", "site.csr"))
    extensions = tmp_path / "site.ext"
    extensions.write_text(
        "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid\nsubjectKeyIdentifier=hash\n"
        + "subjectAltName="
        + ",".join("DNS:" + host for host in hosts)
        + "\n"
    )
    for args in (
        [
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            ca_key,
            "-out",
            ca,
            "-days",
            "1",
            "-subj",
            "/CN=Test CA",
            "-addext",
            "basicConstraints=critical,CA:TRUE",
            "-addext",
            "keyUsage=critical,keyCertSign,cRLSign",
            "-addext",
            "subjectKeyIdentifier=hash",
        ],
        [
            "req",
            "-new",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-keyout",
            key,
            "-out",
            request,
            "-subj",
            "/CN=app.example.com",
        ],
        [
            "x509",
            "-req",
            "-in",
            request,
            "-CA",
            ca,
            "-CAkey",
            ca_key,
            "-CAcreateserial",
            "-extfile",
            extensions,
            "-out",
            cert,
            "-days",
            "1",
        ],
    ):
        subprocess.run(["openssl", *args], check=True, capture_output=True, timeout=15)
    tls = ssl.create_default_context(cafile=str(ca))
    private_marker = "synthetic-patient-log-fixture"

    def local_log(match):
        target = match.group(2)
        if target in {"off", "/dev/null"} or (
            target == "stderr" and "error_log" in match.group(1)
        ):
            return match.group(0)
        assert not target.startswith("syslog:"), (
            "the shipped proxy forwards request logs externally"
        )
        # Keep any file-based logger at its original level/format in a private
        # directory. An inherited or newly added vhost log is observable here.
        return f'{match.group(1)}"{logdir}/configured-{match.start()}.log"'

    with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
        config = source.read_text()
        config = re.sub(
            r"(?m)^(\s*(?:access_log|error_log)\s+)([^;\s]+)", local_log, config
        )
        config = re.sub(
            r"/etc/letsencrypt/live/[^/]+/(?:fullchain|chain)\.pem", str(cert), config
        )
        config = re.sub(r"/etc/letsencrypt/live/[^/]+/privkey\.pem", str(key), config)
        config = config.replace("127.0.0.1:8000", f"127.0.0.1:{server.server_port}")
        config = config.replace("resolver 9.9.9.9 1.1.1.1", "resolver 127.0.0.1")
        config = re.sub(r"(?m)^\s*listen \[::\]:[^;]+;", "", config)
        with socket.socket() as http_port, socket.socket() as https_port:
            http_port.bind(("127.0.0.1", 0))
            https_port.bind(("127.0.0.1", 0))
            plain_port, tls_port = (
                http_port.getsockname()[1],
                https_port.getsockname()[1],
            )
        config = config.replace("listen 80;", f"listen 127.0.0.1:{plain_port};")
        config = config.replace("listen 443 ssl;", f"listen 127.0.0.1:{tls_port} ssl;")
        conf = tmp_path / "nginx.conf"
        conf.write_text(
            "daemon off; pid nginx.pid; error_log logs/master.log; events {}\n"
            "http { access_log logs/access.log; client_body_temp_path body; proxy_temp_path proxy;\n"
            + config
            + "\n}\n"
        )
        command = [nginx, "-p", str(tmp_path) + "/", "-c", str(conf), "-e", "stderr"]
        subprocess.run([*command, "-t"], check=True, capture_output=True, timeout=10)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with (logdir / "stderr.log").open("w") as stderr:
                proxy = subprocess.Popen(command, stdout=stderr, stderr=stderr)
                try:
                    deadline = time.monotonic() + 5
                    pid_file = tmp_path / "nginx.pid"
                    while not pid_file.is_file() or pid_file.read_text().strip() != str(
                        proxy.pid
                    ):
                        assert proxy.poll() is None and time.monotonic() < deadline
                        time.sleep(0.02)
                    for host in hosts:
                        upstream_started.clear()
                        route = "/api/v1/audio/transcriptions"
                        with _connection(tls, tls_port, host) as connection:
                            head = (
                                f"POST {route} HTTP/1.1\r\nHost: {host}\r\n"
                                f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                                "Connection: close\r\n\r\n"
                            )
                            connection.sendall(head.encode() + body[:8192])
                            assert upstream_started.wait(3), (
                                f"{host} buffered the unfinished upload"
                            )
                            assert not list((tmp_path / "body").rglob("*"))
                            connection.sendall(body[8192:])
                            response = http.client.HTTPResponse(connection)
                            response.begin()
                            assert response.status == 200
                        assert received[-1] == (host, route, body)
                        private = f"/api/v1/therapist/patients/{private_marker}-{host}/measures"
                        redirect = http.client.HTTPConnection(
                            "127.0.0.1", plain_port, timeout=5
                        )
                        try:
                            redirect.request("GET", private, headers={"Host": host})
                            reply = redirect.getresponse()
                            assert (reply.status, reply.getheader("Location")) == (
                                301,
                                f"https://{host}{private}",
                            )
                        finally:
                            redirect.close()
                    # A functioning upstream returns the first error. Removing
                    # its listening socket makes nginx itself generate the second.
                    for status in (404, 502):
                        if status == 502:
                            server.shutdown()
                            server.server_close()
                        for host in hosts:
                            path = f"/api/v1/therapist/patients/{private_marker}-{host}-{status}/measures"
                            with _connection(tls, tls_port, host) as connection:
                                connection.sendall(
                                    f"GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n".encode()
                                )
                                reply = http.client.HTTPResponse(connection)
                                reply.begin()
                                assert reply.status == status
                finally:
                    proxy.terminate()
                    proxy.wait(timeout=5)
        finally:
            server.shutdown()
            thread.join(timeout=5)
    for retained_log in logdir.rglob("*"):
        if retained_log.is_file():
            assert private_marker.encode() not in retained_log.read_bytes(), (
                retained_log.name
            )
