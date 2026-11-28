"""ComfyUI headless backend controller and robust WebSocket progress manager."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
import urllib.request
import uuid
from collections.abc import Callable
from typing import Any

COMFY_DIR = "/root/comfy/ComfyUI"
INPUT_ROOT = f"{COMFY_DIR}/input"
OUTPUT_ROOT = f"{COMFY_DIR}/output"
DEFAULT_PORT = 8188
WEBSOCKET_TIMEOUT_SECONDS = 15
STALL_TIMEOUT_SECONDS = 10 * 60
WORKFLOW_TIMEOUT_SECONDS = 45 * 60
PROMPT_MISSING_TIMEOUT_SECONDS = 60


class ComfyWorkflowStalled(TimeoutError):
    """Raised when ComfyUI owns a running prompt but stops making progress."""


def symlink_models(source: str = "/models", target: str = f"{COMFY_DIR}/models") -> None:
    """Symlink the persistent Modal Volume into ComfyUI's model path."""
    if os.path.exists(target) and not os.path.islink(target):
        shutil.rmtree(target)
    if not os.path.exists(target):
        os.symlink(source, target)
        print(f"[Init] Symlinked {source} -> {target}", flush=True)


def start_comfyui(port: int = DEFAULT_PORT) -> subprocess.Popen:
    """Launch headless ComfyUI, keeping models in VRAM.

    Binds 0.0.0.0 rather than loopback so Modal's web_server proxy can forward
    to it. The container is not otherwise network-reachable — the proxy endpoint
    in front of it carries proxy auth — so this does not widen exposure.

    --highvram keeps models on the 96 GB card after they run instead of moving
    them back to system RAM, which the container is billed for by use.
    Attention is not a launch flag: every graph carries comfy-kitchen
    attention as a ModelAttentionBackend node (src/server/comfy/attention.ts),
    the same graph Local and RunningHub run.
    """
    args = [
        "python3",
        "main.py",
        "--port",
        str(port),
        "--listen",
        "0.0.0.0",
        "--disable-auto-launch",
        "--disable-metadata",
        "--highvram",
    ]

    print(f"[ComfyUI] Starting on 0.0.0.0:{port} (highvram)", flush=True)
    return subprocess.Popen(args, cwd=COMFY_DIR)


def wait_for_server(port: int = DEFAULT_PORT, attempts: int = 300, request_timeout: float = 2.0) -> None:
    """Wait until ComfyUI HTTP endpoint responds."""
    for _ in range(attempts):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/history", timeout=request_timeout) as response:
                if response.status == 200:
                    return
        except Exception:
            pass
        time.sleep(1)
    raise RuntimeError(f"ComfyUI backend did not start within {attempts} seconds.")


def audit_workflow_nodes(workflow: dict[str, Any], port: int = DEFAULT_PORT) -> None:
    """Verify that all required node classes are registered in the ComfyUI instance."""
    required = {node["class_type"] for node in workflow.values() if isinstance(node, dict) and "class_type" in node}
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/object_info") as response:
        registered = set(json.loads(response.read().decode("utf-8")))
    missing = sorted(required - registered)
    if missing:
        raise RuntimeError(f"ComfyUI missing required workflow nodes: {missing}")


def find_output_mp4(outputs: dict[str, Any]) -> str | None:
    """Extract path to the generated MP4 file from ComfyUI output history."""
    for node_output in outputs.values():
        if not isinstance(node_output, dict):
            continue
        for entries in node_output.values():
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                filename = entry.get("filename", "")
                if filename.lower().endswith(".mp4"):
                    return os.path.join(OUTPUT_ROOT, entry.get("subfolder", ""), filename)
    return None


def find_output_image(outputs: dict[str, Any]) -> str | None:
    """Extract path to the generated image file (PNG/JPG/WEBP) from ComfyUI output history."""
    for node_output in outputs.values():
        if not isinstance(node_output, dict):
            continue
        for entries in node_output.values():
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict):
                    continue
                filename = entry.get("filename", "")
                if any(filename.lower().endswith(ext) for ext in (".png", ".jpg", ".jpeg", ".webp")):
                    return os.path.join(OUTPUT_ROOT, entry.get("subfolder", ""), filename)
    return None


def _request_json(url: str, *, data: dict | None = None, timeout: float = 5.0) -> dict:
    request_data = None
    headers = {}
    if data is not None:
        request_data = json.dumps(data).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=request_data, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as response:
        value = json.loads(response.read().decode("utf-8"))
    return value if isinstance(value, dict) else {}


def _queue_contains(entries: object, prompt_id: str) -> bool:
    if not isinstance(entries, list):
        return False
    return any(
        isinstance(entry, list) and len(entry) > 1 and entry[1] == prompt_id
        for entry in entries
    )


def prompt_state(prompt_id: str, port: int = DEFAULT_PORT) -> tuple[str, dict | None]:
    """Return ComfyUI's state for one submitted prompt."""
    try:
        queue = _request_json(f"http://127.0.0.1:{port}/queue", timeout=3.0)
        if _queue_contains(queue.get("queue_running"), prompt_id):
            return "running", None
        if _queue_contains(queue.get("queue_pending"), prompt_id):
            return "pending", None
        history = _request_json(f"http://127.0.0.1:{port}/history/{prompt_id}", timeout=3.0)
        record = history.get(prompt_id)
        if isinstance(record, dict):
            return "finished", record
    except Exception as exc:
        print(f"[Watchdog] Error polling prompt state: {exc}", flush=True)
    return "missing", None


def cancel_prompt(prompt_id: str, port: int = DEFAULT_PORT) -> bool:
    """Cancel a running or pending ComfyUI prompt."""
    try:
        response = _request_json(
            f"http://127.0.0.1:{port}/api/jobs/{prompt_id}/cancel",
            data={},
            timeout=5.0,
        )
        return response.get("cancelled") is True
    except Exception:
        return False


def _history_outputs(prompt_id: str, record: dict) -> dict:
    status = record.get("status") or {}
    if isinstance(status, dict) and status.get("status_str") == "error":
        messages = status.get("messages") or []
        detail = json.dumps(messages, ensure_ascii=False)[:4000]
        raise RuntimeError(f"ComfyUI execution failed: {detail}")
    outputs = record.get("outputs")
    return outputs if isinstance(outputs, dict) else {}


def submit_and_watch(
    workflow: dict[str, Any],
    port: int = DEFAULT_PORT,
    on_event: Callable[[str, dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Submit a workflow prompt and robustly monitor WebSocket events with watchdog."""
    from websocket import WebSocketTimeoutException, create_connection

    client_id = uuid.uuid4().hex
    ws_url = f"ws://127.0.0.1:{port}/ws?clientId={client_id}"
    websocket = None
    for attempt in range(15):
        try:
            websocket = create_connection(ws_url, timeout=WEBSOCKET_TIMEOUT_SECONDS)
            break
        except Exception:
            time.sleep(0.5)
    if websocket is None:
        websocket = create_connection(ws_url, timeout=WEBSOCKET_TIMEOUT_SECONDS)
    prompt_id: str | None = None
    finished = False

    try:
        payload = json.dumps({"prompt": workflow, "client_id": client_id}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/prompt",
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req) as resp:
            submitted = json.loads(resp.read().decode("utf-8"))
        prompt_id = submitted.get("prompt_id")

        workflow_deadline = time.monotonic() + WORKFLOW_TIMEOUT_SECONDS
        last_progress_at = time.monotonic()
        missing_since: float | None = None
        last_watchdog_state: str | None = None

        while True:
            try:
                raw = websocket.recv()
            except WebSocketTimeoutException as error:
                now = time.monotonic()
                if now >= workflow_deadline:
                    raise TimeoutError(
                        f"ComfyUI did not finish within {WORKFLOW_TIMEOUT_SECONDS} seconds"
                    ) from error

                try:
                    state, record = prompt_state(prompt_id, port)
                except Exception as state_error:
                    state, record = "unreachable", None
                    print(f"[Watchdog] Could not read prompt state: {state_error}", flush=True)

                if state != last_watchdog_state:
                    print(f"[Watchdog] Prompt {prompt_id} state: {state}", flush=True)
                    last_watchdog_state = state

                if state == "finished" and record is not None:
                    outputs = _history_outputs(prompt_id, record)
                    finished = True
                    return outputs
                if state in ("pending", "running"):
                    missing_since = None
                    if now - last_progress_at >= STALL_TIMEOUT_SECONDS:
                        raise ComfyWorkflowStalled(
                            f"ComfyUI prompt {prompt_id} made no progress for {STALL_TIMEOUT_SECONDS}s"
                        ) from error
                    continue
                if state == "missing":
                    missing_since = missing_since or now
                    if now - missing_since >= PROMPT_MISSING_TIMEOUT_SECONDS:
                        raise RuntimeError(f"ComfyUI lost prompt {prompt_id}") from error
                    continue
                continue

            if not isinstance(raw, str):
                continue

            msg = json.loads(raw)
            data = msg.get("data", {})
            if data.get("prompt_id") != prompt_id:
                continue

            msg_type = str(msg.get("type", ""))
            last_progress_at = time.monotonic()
            missing_since = None

            if on_event:
                on_event(msg_type, data)

            if msg_type == "execution_error":
                detail = json.dumps(data, ensure_ascii=False)[:3000]
                raise RuntimeError(f"ComfyUI execution error: {detail}")
            if msg_type == "execution_success":
                break
            if msg_type == "executing" and data.get("node") is None:
                break

        # Fetch completed history
        history_url = f"http://127.0.0.1:{port}/history/{prompt_id}"
        req = urllib.request.Request(history_url)
        with urllib.request.urlopen(req) as resp:
            history = json.loads(resp.read().decode("utf-8"))

        record = history.get(prompt_id, {})
        outputs = _history_outputs(prompt_id, record)
        finished = True
        return outputs
    finally:
        if prompt_id is not None and not finished:
            cancel_prompt(prompt_id, port)
        websocket.close()
