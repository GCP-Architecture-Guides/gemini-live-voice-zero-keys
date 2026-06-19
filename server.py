#!/usr/bin/env python3
# Copyright 2023 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# This code is for PoC environment only.
# This demo code is not built for production workload.

"""
Gemini Live Voice — Backend Server.

Uses Python standard library + google-auth.

Provides:
  GET  /api/token    → Returns a cached, scoped OAuth2 access token
  GET  /api/config   → Returns project config (no secrets)
  GET  /healthz      → Health check for Cloud Run
  GET  /*            → Serves static frontend files

Two modes:
  LOCAL:     Uses gcloud CLI → IAM Credentials API → scoped SA token
  CLOUD RUN: Uses google.auth.default() with attached SA → scoped token directly

Security:
  - IAP integration: reads X-Goog-Authenticated-User-Email for audit logging
  - Structured JSON logging for Cloud Logging / Log Explorer
  - Request audit trail: who, what, when, IP, user-agent
"""

import http.server
import json
import os
import sys
import time
import logging
import threading
from datetime import datetime, timezone

# ── Configuration ─────────────────────────────────────────────────────
HTTP_PORT = int(os.environ.get("PORT", 8080))
PROJECT_ID = os.environ.get("GCP_PROJECT", "your-gcp-project-id")
LOCATION = os.environ.get("GCP_LOCATION", "us-central1")

SERVICE_ACCOUNT = os.environ.get(
    "GCP_SA", "gemini-live-sa@your-gcp-project-id.iam.gserviceaccount.com"
)
FRONTEND_DIR = os.path.dirname(os.path.abspath(__file__))

SYSTEM_INSTRUCTION = os.environ.get(
    "SYSTEM_INSTRUCTION",
    "You are a helpful live voice assistant. Respond concisely."
)

# Auto-detect Cloud Run (K_SERVICE is always set on Cloud Run)
IS_CLOUD_RUN = "K_SERVICE" in os.environ
CLOUD_RUN_SERVICE = os.environ.get("K_SERVICE", "local")
CLOUD_RUN_REVISION = os.environ.get("K_REVISION", "local")

GENERATIVE_LANGUAGE_SCOPE = "https://www.googleapis.com/auth/generative-language"


# ── Structured Logging ────────────────────────────────────────────────

class CloudJsonFormatter(logging.Formatter):
    """Format logs as JSON for Cloud Logging / Log Explorer.
    
    Cloud Logging automatically parses JSON log entries and indexes
    fields like severity, message, and custom labels.
    See: https://cloud.google.com/logging/docs/structured-logging
    """

    SEVERITY_MAP = {
        logging.DEBUG: "DEBUG",
        logging.INFO: "INFO",
        logging.WARNING: "WARNING",
        logging.ERROR: "ERROR",
        logging.CRITICAL: "CRITICAL",
    }

    def format(self, record):
        log_entry = {
            "severity": self.SEVERITY_MAP.get(record.levelno, "DEFAULT"),
            "message": record.getMessage(),
            "timestamp": datetime.fromtimestamp(record.created, tz=timezone.utc).isoformat(),
            "logging.googleapis.com/labels": {
                "service": CLOUD_RUN_SERVICE,
                "revision": CLOUD_RUN_REVISION,
            },
        }

        # Add extra fields from the log record (request context, user info, etc.)
        for key in ("user", "ip", "user_agent", "method", "path",
                     "status", "duration_ms", "token_source", "error"):
            val = getattr(record, key, None)
            if val is not None:
                log_entry[key] = val

        if record.exc_info:
            log_entry["error"] = self.formatException(record.exc_info)

        return json.dumps(log_entry, default=str)


def setup_logging():
    """Configure structured JSON logging for Cloud Run, human-readable for local."""
    logger = logging.getLogger("gemini-live")
    logger.setLevel(logging.INFO)
    logger.handlers.clear()

    handler = logging.StreamHandler(sys.stdout)

    if IS_CLOUD_RUN:
        handler.setFormatter(CloudJsonFormatter())
    else:
        # Human-readable for local dev
        handler.setFormatter(logging.Formatter(
            "%(asctime)s [%(levelname)s] %(message)s",
            datefmt="%H:%M:%S"
        ))

    logger.addHandler(handler)
    return logger


log = setup_logging()


# ── Token Cache ───────────────────────────────────────────────────────

_token_cache = {
    "token": None,
    "expires_at": 0,  # epoch seconds
}
_token_lock = threading.Lock()

# Refresh 5 minutes before expiry to avoid edge-case failures
TOKEN_REFRESH_BUFFER_SECS = 300


def get_cached_token() -> str:
    """Return a cached token if still valid, else mint a new one. Thread-safe."""
    with _token_lock:
        now = time.time()
        if _token_cache["token"] and now < _token_cache["expires_at"] - TOKEN_REFRESH_BUFFER_SECS:
            log.info("Token served from cache (expires in %ds)",
                     int(_token_cache["expires_at"] - now))
            return _token_cache["token"]

        # Mint fresh token
        start = time.time()
        token = _get_access_token()
        duration_ms = int((time.time() - start) * 1000)

        # Cache for 1 hour (3600s)
        _token_cache["token"] = token
        _token_cache["expires_at"] = now + 3600

        source = "cloud_run" if IS_CLOUD_RUN else "iam_credentials_api"
        log.info("New token minted via %s (%dms)", source, duration_ms,
                 extra={"token_source": source, "duration_ms": duration_ms})

        return token


def _get_access_token() -> str:
    """Get a scoped access token (auto-selects local vs Cloud Run path)."""
    if IS_CLOUD_RUN:
        return _get_access_token_cloud_run()
    else:
        return _get_access_token_local()


def _get_access_token_cloud_run() -> str:
    """Get a scoped SA token directly on Cloud Run.
    
    Cloud Run returns compute engine credentials from google.auth.default().
    These credentials ignore the 'scopes' parameter, so we must explicitly
    create scoped credentials after obtaining them.
    """
    import google.auth
    import google.auth.transport.requests

    credentials, _ = google.auth.default()

    # Compute engine creds need explicit scoping
    if hasattr(credentials, 'with_scopes'):
        credentials = credentials.with_scopes([GENERATIVE_LANGUAGE_SCOPE])
    elif hasattr(credentials, 'requires_scopes') and credentials.requires_scopes:
        credentials = credentials.with_scopes([GENERATIVE_LANGUAGE_SCOPE])

    credentials.refresh(google.auth.transport.requests.Request())
    return credentials.token


def _get_access_token_local() -> str:
    """Get a scoped SA token via IAM Credentials API (local dev)."""
    import subprocess, json as _json

    gcloud_token = subprocess.run(
        ["gcloud", "auth", "print-access-token", "--quiet"],
        capture_output=True, text=True, timeout=10,
    )
    if gcloud_token.returncode != 0:
        raise RuntimeError(f"gcloud auth failed: {gcloud_token.stderr.strip()}")

    result = subprocess.run(
        [
            "curl", "-s", "-X", "POST",
            f"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/{SERVICE_ACCOUNT}:generateAccessToken",
            "-H", f"Authorization: Bearer {gcloud_token.stdout.strip()}",
            "-H", "Content-Type: application/json",
            "-d", _json.dumps({
                "scope": [GENERATIVE_LANGUAGE_SCOPE],
                "lifetime": "3600s",
            }),
        ],
        capture_output=True, text=True, timeout=15,
    )
    if result.returncode != 0:
        raise RuntimeError(f"IAM API call failed: {result.stderr.strip()}")

    data = _json.loads(result.stdout)
    if "error" in data:
        raise RuntimeError(data["error"].get("message", str(data["error"])))

    return data["accessToken"]


# ── Request Context Helpers ───────────────────────────────────────────

def _get_request_context(handler) -> dict:
    """Extract security-relevant context from the incoming request.
    
    On Cloud Run behind IAP:
      - X-Goog-Authenticated-User-Email: accounts.google.com:user@example.com
      - X-Goog-Authenticated-User-Id: accounts.google.com:1234567890
    
    Always available:
      - Client IP (X-Forwarded-For on Cloud Run, or direct IP)
      - User-Agent
      - Timestamp
    """
    # IAP user identity (set by IAP, trusted because IAP validates the JWT)
    iap_email = handler.headers.get("X-Goog-Authenticated-User-Email", "")
    iap_user_id = handler.headers.get("X-Goog-Authenticated-User-Id", "")

    # Clean the "accounts.google.com:" prefix from IAP headers
    if ":" in iap_email:
        iap_email = iap_email.split(":", 1)[1]
    if ":" in iap_user_id:
        iap_user_id = iap_user_id.split(":", 1)[1]

    # Client IP — X-Forwarded-For on Cloud Run, direct connection otherwise
    forwarded_for = handler.headers.get("X-Forwarded-For", "")
    client_ip = forwarded_for.split(",")[0].strip() if forwarded_for else handler.client_address[0]

    return {
        "user": iap_email or "anonymous",
        "user_id": iap_user_id or None,
        "ip": client_ip,
        "user_agent": handler.headers.get("User-Agent", "unknown"),
        "method": handler.command,
        "path": handler.path,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


# ── HTTP Handler ──────────────────────────────────────────────────────

# Minimal 1x1 transparent PNG for favicon
FAVICON_BYTES = (
    b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01'
    b'\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89'
    b'\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01'
    b'\r\n\xb4\x00\x00\x00\x00IEND\xaeB`\x82'
)


class GeminiLiveHandler(http.server.SimpleHTTPRequestHandler):
    """Custom handler that serves API endpoints + static files."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=FRONTEND_DIR, **kwargs)

    def do_GET(self):
        if self.path == "/api/token":
            self._handle_token()
        elif self.path == "/api/config":
            self._handle_config()
        elif self.path == "/healthz":
            self._handle_health()
        elif self.path == "/favicon.ico":
            self._handle_favicon()
        else:
            super().do_GET()

    def _send_json(self, data, status=200):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _handle_token(self):
        ctx = _get_request_context(self)
        start = time.time()

        try:
            token = get_cached_token()
            duration_ms = int((time.time() - start) * 1000)

            log.info(
                "TOKEN_GRANTED user=%s ip=%s duration=%dms",
                ctx["user"], ctx["ip"], duration_ms,
                extra={**ctx, "status": 200, "duration_ms": duration_ms}
            )
            self._send_json({
                "token": token,
                "project": PROJECT_ID,
                "location": LOCATION,
                "systemInstruction": SYSTEM_INSTRUCTION,
            })
        except Exception as e:
            duration_ms = int((time.time() - start) * 1000)
            log.error(
                "TOKEN_DENIED user=%s ip=%s error=%s",
                ctx["user"], ctx["ip"], str(e),
                extra={**ctx, "status": 500, "duration_ms": duration_ms, "error": str(e)}
            )
            self._send_json({"error": str(e)}, status=500)

    def _handle_config(self):
        ctx = _get_request_context(self)
        log.info("CONFIG_REQUEST user=%s ip=%s", ctx["user"], ctx["ip"], extra=ctx)

        self._send_json({
            "project": PROJECT_ID,
            "location": LOCATION,
            "mode": "cloud_run" if IS_CLOUD_RUN else "local",
            "systemInstruction": SYSTEM_INSTRUCTION,
        })

    def _handle_health(self):
        """Health check endpoint for Cloud Run.
        
        Cloud Run calls this to determine if the container is ready.
        Returns 200 with service metadata.
        """
        self._send_json({
            "status": "healthy",
            "service": CLOUD_RUN_SERVICE,
            "revision": CLOUD_RUN_REVISION,
            "mode": "cloud_run" if IS_CLOUD_RUN else "local",
            "timestamp": datetime.now(timezone.utc).isoformat(),
        })

    def _handle_favicon(self):
        """Serve a minimal favicon to prevent 404 noise in logs."""
        self.send_response(200)
        self.send_header("Content-Type", "image/png")
        self.send_header("Content-Length", str(len(FAVICON_BYTES)))
        self.send_header("Cache-Control", "public, max-age=86400")
        self.end_headers()
        self.wfile.write(FAVICON_BYTES)

    def end_headers(self):
        # Ensure correct MIME for JS worklets
        if hasattr(self, '_headers_buffer'):
            for i, line in enumerate(self._headers_buffer):
                if b'Content-Type' in line and self.path.endswith('.js'):
                    self._headers_buffer[i] = b'Content-Type: application/javascript\r\n'
        super().end_headers()

    def log_message(self, format, *args):
        """Suppress default request logging — we handle it via structured logging."""
        pass


# ── Main ──────────────────────────────────────────────────────────────

def main():
    mode = "☁️  Cloud Run (IAP protected)" if IS_CLOUD_RUN else "💻 Local (gcloud → SA impersonation)"
    server = http.server.HTTPServer(("0.0.0.0", HTTP_PORT), GeminiLiveHandler)

    if IS_CLOUD_RUN:
        log.info(
            "Server starting",
            extra={
                "port": HTTP_PORT,
                "service": CLOUD_RUN_SERVICE,
                "revision": CLOUD_RUN_REVISION,
                "project": PROJECT_ID,
                "service_account": SERVICE_ACCOUNT,
                "system_instruction": SYSTEM_INSTRUCTION[:100],
            }
        )
    else:
        print(f"""
╔═══════════════════════════════════════════════════════════════╗
║        Gemini Live Voice — gemini-3.1-flash-live-preview      ║
╠═══════════════════════════════════════════════════════════════╣
║                                                               ║
║  🌐  Web UI:     http://localhost:{HTTP_PORT:<5}                      ║
║  🔑  Auth:       {mode:<43}║
║  📦  Project:    {PROJECT_ID:<43}║
║  📍  Location:   {LOCATION:<43}║
║  🤖  SA:         {SERVICE_ACCOUNT:<43}║
║  💬  Instruction: {SYSTEM_INSTRUCTION[:40] + '…' if len(SYSTEM_INSTRUCTION) > 40 else SYSTEM_INSTRUCTION:<42}║
║  🏥  Health:     http://localhost:{HTTP_PORT}/healthz              ║
║                                                               ║
╚═══════════════════════════════════════════════════════════════╝
""")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log.info("Server stopped by user")
        server.server_close()


if __name__ == "__main__":
    main()
