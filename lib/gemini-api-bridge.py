#!/usr/bin/env python3
"""Lightweight OpenAI-compatible HTTP /v1 bridge wrapping HanaokaYuzu/Gemini-API."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8080"))
GEMINI_API_DIR = Path(
    os.environ.get(
        "GEMINI_API_DIR",
        str(Path(__file__).resolve().parent.parent / "service" / "Gemini-API-master"),
    )
)
COOKIES_PATH = Path(os.environ.get("GEMINI_COOKIES_FILE", str(GEMINI_API_DIR / "cookies.json")))

SRC_DIR = GEMINI_API_DIR / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from gemini_webapi import GeminiClient  # noqa: E402

FALLBACK_MODELS = ["gemini-flash", "gemini-pro", "gemini-flash-lite"]


def load_cookies(path: Path) -> tuple[str | None, str | None, dict[str, str]]:
    """Load __Secure-1PSID / __Secure-1PSIDTS from env or cookies.json."""
    psid = os.environ.get("GEMINI_SECURE_1PSID") or None
    psidts = os.environ.get("GEMINI_SECURE_1PSIDTS") or None
    extras: dict[str, str] = {}

    if path.is_file():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            flat: dict[str, str] = {}
            if isinstance(raw, list):
                for item in raw:
                    if isinstance(item, dict) and isinstance(item.get("name"), str) and isinstance(item.get("value"), str):
                        flat[item["name"]] = item["value"]
            elif isinstance(raw, dict):
                for k, v in raw.items():
                    if isinstance(k, str) and isinstance(v, str):
                        flat[k] = v
            psid = psid or flat.get("__Secure-1PSID")
            psidts = psidts or flat.get("__Secure-1PSIDTS")
            extras = {k: v for k, v in flat.items() if k not in {"__Secure-1PSID", "__Secure-1PSIDTS"}}
        except Exception as exc:
            print(f"[bridge] Warning: failed to parse cookies file {path}: {exc}", flush=True)

    return psid, psidts, extras


def messages_to_prompt(messages: list[dict[str, Any]]) -> str:
    """Convert OpenAI chat messages into a single structured prompt for GeminiClient."""
    if not messages:
        return "Hello."
    if len(messages) == 1 and isinstance(messages[0].get("content"), str):
        return messages[0]["content"]

    system_parts: list[str] = []
    turns: list[str] = []
    for msg in messages:
        role = str(msg.get("role", "user")).lower()
        content = msg.get("content", "")
        if isinstance(content, list):
            text_chunks = [
                str(part.get("text", ""))
                for part in content
                if isinstance(part, dict) and part.get("type") == "text"
            ]
            content = "\n".join(text_chunks)
        text = str(content or "").strip()
        if not text:
            continue
        if role == "system":
            system_parts.append(text)
        elif role == "assistant":
            turns.append(f"Assistant:\n{text}")
        else:
            turns.append(f"User:\n{text}")

    sections: list[str] = []
    if system_parts:
        sections.append("SYSTEM INSTRUCTIONS:\n" + "\n\n".join(system_parts))
    if turns:
        sections.append("\n\n".join(turns))
    sections.append("Assistant:")
    return "\n\n".join(sections)


class AsyncBridge:
    """Runs GeminiClient on one persistent asyncio loop in a background thread."""

    def __init__(self) -> None:
        self.loop = asyncio.new_event_loop()
        self._ready = threading.Event()
        self.client: GeminiClient | None = None
        self.init_lock: asyncio.Lock | None = None
        self.last_error: str | None = None
        self.authenticated = False
        self._cookies_mtime: float = -1.0
        self.thread = threading.Thread(target=self._run_loop, daemon=True)
        self.thread.start()
        self._ready.wait(timeout=5.0)

    def _run_loop(self) -> None:
        asyncio.set_event_loop(self.loop)
        self.init_lock = asyncio.Lock()
        self._ready.set()
        self.loop.run_forever()

    async def _ensure_client(self) -> GeminiClient:
        if self.init_lock is None:
            self.init_lock = asyncio.Lock()
        async with self.init_lock:
            cur_mtime = COOKIES_PATH.stat().st_mtime if COOKIES_PATH.is_file() else 0.0
            if (
                self.client is not None
                and getattr(self.client, "_running", False)
                and cur_mtime == self._cookies_mtime
            ):
                return self.client

            if self.client is not None:
                try:
                    await self.client.close()
                except Exception:
                    pass
                self.client = None

            psid, psidts, extras = load_cookies(COOKIES_PATH)
            proxy = os.environ.get("HTTPS_PROXY") or os.environ.get("HTTP_PROXY") or None
            client = GeminiClient(secure_1psid=psid, secure_1psidts=psidts, proxy=proxy)
            if extras:
                client.cookies = extras
            try:
                await client.init(timeout=180, auto_close=False, auto_refresh=True, verbose=False)
                self.client = client
                self._cookies_mtime = cur_mtime
                self.authenticated = bool(psid)
                self.last_error = None
                print(
                    f"[bridge] GeminiClient initialized (cookies={'yes' if psid else 'anonymous'})",
                    flush=True,
                )
                return client
            except Exception as exc:
                detail = str(exc).strip() or type(exc).__name__
                self.last_error = detail
                hint = (
                    f" Export valid Gemini cookies (__Secure-1PSID and __Secure-1PSIDTS) to {COOKIES_PATH} or set GEMINI_SECURE_1PSID."
                    if not psid
                    else ""
                )
                raise RuntimeError(f"Gemini-API init failed: {detail}.{hint}") from exc

    def run_coro(self, coro: Any, timeout: float = 180.0) -> Any:
        fut = asyncio.run_coroutine_threadsafe(coro, self.loop)
        try:
            return fut.result(timeout=timeout)
        except TimeoutError as exc:
            fut.cancel()
            raise RuntimeError(
                f"Gemini-API timed out after {int(timeout)}s. If no cookies are set, add __Secure-1PSID to {COOKIES_PATH}."
            ) from exc

    def get_models(self) -> list[str]:
        async def _list() -> list[str]:
            client = await self._ensure_client()
            models = client.list_models()
            if not models:
                return list(FALLBACK_MODELS)
            names = [m.model_name for m in models if getattr(m, "model_name", None)]
            return sorted(set(names)) or list(FALLBACK_MODELS)

        return self.run_coro(_list(), timeout=60.0)

    def stream_completion(
        self,
        prompt: str,
        model: str | None,
        on_chunk: Any,
        cancel_event: threading.Event,
    ) -> str:
        async def _stream() -> str:
            client = await self._ensure_client()
            selected_model = None if not model or model == "default" else model
            full_text = ""
            async for output in client.generate_content_stream(
                prompt,
                model=selected_model,
                temporary=True,
            ):
                if cancel_event.is_set():
                    break
                thought = getattr(output, "thoughts_delta", "") or ""
                if thought:
                    on_chunk("thinking", thought)
                delta = getattr(output, "text_delta", "") or ""
                if delta:
                    full_text += delta
                    on_chunk("content", delta)
            return full_text

        return self.run_coro(_stream(), timeout=240.0)


BRIDGE = AsyncBridge()


def make_chunk(chat_id: str, model: str, delta: dict[str, Any], finish_reason: str | None = None) -> bytes:
    payload = {
        "id": chat_id,
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model,
        "choices": [
            {
                "index": 0,
                "delta": delta,
                "finish_reason": finish_reason,
            }
        ],
    }
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")

    def _send_json(self, status: int, data: dict[str, Any]) -> None:
        raw = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/health":
            self._send_json(
                200,
                {
                    "status": "ok",
                    "backend": "gemini-api-bridge",
                    "target": "GeminiClient.generate_content_stream",
                    "authenticated": BRIDGE.authenticated,
                    "cookiesFileExists": COOKIES_PATH.is_file(),
                },
            )
            return

        if path == "/v1/models":
            try:
                models = BRIDGE.get_models()
                self._send_json(
                    200,
                    {
                        "object": "list",
                        "data": [
                            {"id": m, "object": "model", "owned_by": "gemini-webapi"}
                            for m in models
                        ],
                    },
                )
            except Exception as exc:
                msg = str(exc).strip() or type(exc).__name__
                self._send_json(502, {"error": {"message": msg, "type": "bridge_error"}})
            return

        self._send_json(404, {"error": {"message": "Not found."}})

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0]
        if path != "/v1/chat/completions":
            self._send_json(404, {"error": {"message": "Not found."}})
            return

        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length) if length > 0 else b"{}"
        try:
            payload = json.loads(body.decode("utf-8"))
        except Exception:
            self._send_json(400, {"error": {"message": "Invalid JSON body."}})
            return

        model = str(payload.get("model") or "gemini-flash")
        messages = payload.get("messages") or []
        wants_stream = bool(payload.get("stream", False))
        prompt = messages_to_prompt(messages)
        chat_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"

        if wants_stream:
            self.send_response(200)
            self._cors_headers()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache, no-transform")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            cancel_event = threading.Event()
            write_lock = threading.Lock()

            def emit(kind: str, text: str) -> None:
                if cancel_event.is_set():
                    return
                delta = {"reasoning_content": text} if kind == "thinking" else {"content": text}
                chunk = make_chunk(chat_id, model, delta)
                with write_lock:
                    try:
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        cancel_event.set()

            try:
                BRIDGE.stream_completion(prompt, model, emit, cancel_event)
                if not cancel_event.is_set():
                    with write_lock:
                        self.wfile.write(make_chunk(chat_id, model, {}, finish_reason="stop"))
                        self.wfile.write(b"data: [DONE]\n\n")
                        self.wfile.flush()
            except Exception as exc:
                if not cancel_event.is_set():
                    err_payload = json.dumps({"error": {"message": str(exc)}}, ensure_ascii=False)
                    with write_lock:
                        try:
                            self.wfile.write(f"data: {err_payload}\n\n".encode("utf-8"))
                            self.wfile.write(b"data: [DONE]\n\n")
                            self.wfile.flush()
                        except (BrokenPipeError, ConnectionResetError):
                            pass
            return

        # Non-streaming mode
        chunks: list[str] = []
        cancel_event = threading.Event()
        try:
            text = BRIDGE.stream_completion(
                prompt,
                model,
                lambda k, t: chunks.append(t) if k == "content" else None,
                cancel_event,
            )
            self._send_json(
                200,
                {
                    "id": chat_id,
                    "object": "chat.completion",
                    "created": int(time.time()),
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "message": {"role": "assistant", "content": text or "".join(chunks)},
                            "finish_reason": "stop",
                        }
                    ],
                },
            )
        except Exception as exc:
            self._send_json(502, {"error": {"message": str(exc), "type": "bridge_error"}})

    def log_message(self, fmt: str, *args: Any) -> None:
        return


def main() -> None:
    print(f"[bridge] Gemini-API /v1 bridge listening at http://{HOST}:{PORT}/v1", flush=True)
    print(f"[bridge] Source dir : {GEMINI_API_DIR}", flush=True)
    print(f"[bridge] Cookies    : {COOKIES_PATH} ({'found' if COOKIES_PATH.is_file() else 'not set'})", flush=True)
    server = ThreadingHTTPServer((HOST, PORT), BridgeHandler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
