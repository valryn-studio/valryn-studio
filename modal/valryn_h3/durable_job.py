"""Durable, bounded ComfyUI execution used by the Modal method worker."""

from __future__ import annotations

import json
import shutil
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable

WEBSOCKET_HEARTBEAT_SECONDS = 15
STALL_TIMEOUT_SECONDS = 5 * 60
WORKFLOW_TIMEOUT_SECONDS = 45 * 60
PROMPT_MISSING_TIMEOUT_SECONDS = 60
MAX_GRAPH_NODES = 512
MAX_STAGED_INPUT_BYTES = 256 * 1024 * 1024
ALLOWED_LOADERS = {"LoadImage": "image", "LoadVideo": "file", "LoadAudio": "audio"}
# Core nodes that read a named file from ComfyUI's folders: refused, since no server-built graph uses them
# and their file is never one staged in the request.
REFUSED_LOADERS = {"LoadImageMask", "LoadImageOutput", "LoadLatent", "VHS_LoadVideo", "VHS_LoadVideoPath", "VHS_LoadAudio", "VHS_LoadImages", "VHS_LoadImagesPath"}


class WorkflowStalled(TimeoutError):
    pass


class GpuAttemptTiming:
    """Keep exact completed attempt timing separate from unfinished heartbeats."""

    def __init__(self, previous: list[dict], attempt: int, clock: Callable[[], float] = time.perf_counter,
                 gpu: str | None = None):
        self.previous = [dict(entry) for entry in previous]
        self.attempt = attempt
        self.clock = clock
        self.gpu = gpu
        self.started = clock()
        self.finished: float | None = None

    def finish(self) -> None:
        self.finished = self.clock()

    def snapshot(self) -> list[dict]:
        end = self.finished if self.finished is not None else self.clock()
        entry = {"attempt": self.attempt, "gpu_seconds": max(0, end - self.started),
                 "complete": self.finished is not None}
        # Each attempt says which GPU it ran on, so a resumed call priced
        # across a redeploy is priced per attempt, at that attempt's rate.
        if self.gpu:
            entry["gpu"] = self.gpu
        return self.previous + [entry]


def validate_job_id(job_id: object) -> str:
    """Require canonical UUIDs before a job id is used as a key or path."""
    if not isinstance(job_id, str):
        raise ValueError("job id must be a UUID")
    try:
        parsed = uuid.UUID(job_id)
    except (ValueError, AttributeError) as exc:
        raise ValueError("job id must be a UUID") from exc
    if str(parsed) != job_id.lower():
        raise ValueError("job id must be a canonical UUID")
    return str(parsed)


def validate_graph(graph: object, staged_names: set[str]) -> dict[str, Any]:
    """Accept only a bounded Comfy API graph whose file inputs were staged here."""
    if not isinstance(graph, dict) or not graph or len(graph) > MAX_GRAPH_NODES:
        raise ValueError("prompt graph must contain between 1 and 512 nodes")
    for node_id, node in graph.items():
        if not isinstance(node_id, str) or not isinstance(node, dict):
            raise ValueError("prompt graph contains an invalid node")
        class_type = node.get("class_type")
        inputs = node.get("inputs")
        if not isinstance(class_type, str) or not isinstance(inputs, dict):
            raise ValueError(f"prompt graph node {node_id} is malformed")
        if class_type in REFUSED_LOADERS:
            raise ValueError(f"prompt graph node {node_id} loads a file Valryn did not stage ({class_type})")
        key = ALLOWED_LOADERS.get(class_type)
        if key:
            value = inputs.get(key)
            if not isinstance(value, str) or value not in staged_names:
                raise ValueError(f"prompt graph node {node_id} references an unstaged file")
    return graph


def stage_inputs(raw_inputs: dict[str, bytes], input_root: str) -> tuple[dict[str, str], list[Path]]:
    root = Path(input_root).resolve()
    root.mkdir(parents=True, exist_ok=True)
    names: dict[str, str] = {}
    paths: list[Path] = []
    for logical_name, payload in raw_inputs.items():
        if not isinstance(logical_name, str) or not isinstance(payload, bytes):
            raise ValueError("staged inputs must map names to bytes")
        if len(payload) > MAX_STAGED_INPUT_BYTES:
            raise ValueError(f"staged input is too large: {logical_name}")
        suffix = Path(logical_name).suffix.lower()[:16]
        filename = f"valryn-{uuid.uuid4().hex}{suffix}"
        target = (root / filename).resolve()
        if target.parent != root:
            raise ValueError("staged input escaped the input directory")
        target.write_bytes(payload)
        names[logical_name] = filename
        paths.append(target)
    return names, paths


def persist_outputs(outputs: dict[str, Any], output_root: str, job_dir: Path, job_id: str) -> tuple[dict[str, Any], list[Path]]:
    """Copy every ComfyUI output into the job's durable folder.

    Only type "output" is a result. LoadVideo previews the file it loaded as an
    item of type "input", which is not in the output folder, so such items are
    dropped from the manifest rather than failing a render already paid for.

    Returns the manifest rewritten to name the copies, and the ComfyUI files
    that were copied (with their subfolder), so the caller can remove them.
    """
    job_dir.mkdir(parents=True, exist_ok=True)
    persisted = json.loads(json.dumps(outputs))
    sources: list[Path] = []
    for node_output in persisted.values():
        if not isinstance(node_output, dict):
            continue
        for key in ("images", "videos", "audio", "gifs"):
            items = node_output.get(key)
            if not isinstance(items, list):
                continue
            node_output[key] = items = [item for item in items if not isinstance(item, dict) or item.get("type", "output") == "output"]
            for item in items:
                if not isinstance(item, dict) or not isinstance(item.get("filename"), str):
                    continue
                source = _output_file(output_root, item)
                if not source.is_file():
                    raise FileNotFoundError(f"ComfyUI output is missing: {item['filename']}")
                safe_name = f"{len(sources):03d}-{Path(item['filename']).name}"
                shutil.copyfile(source, job_dir / safe_name)
                sources.append(source)
                item.update({"filename": safe_name, "subfolder": job_id, "type": "durable"})
    return persisted, sources


def _output_file(output_root: str, item: dict[str, Any]) -> Path:
    """The file a ComfyUI output item names, refused unless it lies inside the output folder.

    Persisted outputs are copied out and later deleted, so a subfolder of ".."
    or an absolute filename must never reach a file outside that folder.
    """
    source = Path(output_root) / str(item.get("subfolder") or "") / str(item["filename"])
    if source.is_symlink():
        raise ValueError(f"ComfyUI output is a link: {item['filename']}")
    base = Path(output_root).resolve()
    resolved = source.resolve()
    if resolved == base or not resolved.is_relative_to(base):
        raise ValueError(f"ComfyUI output leaves the output folder: {item['filename']}")
    return source


def rewrite_staged_names(graph: dict[str, Any], names: dict[str, str]) -> None:
    for node in graph.values():
        key = ALLOWED_LOADERS.get(node.get("class_type"))
        if key and node.get("inputs", {}).get(key) in names:
            node["inputs"][key] = names[node["inputs"][key]]


def _json(url: str, *, data: dict | None = None, timeout: float = 5) -> dict:
    body = json.dumps(data).encode("utf-8") if data is not None else None
    request = urllib.request.Request(
        url,
        data=body,
        headers={"Content-Type": "application/json"} if body else {},
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        raw = response.read().decode("utf-8")
    # ComfyUI answers POST /queue and POST /interrupt with an empty 200 body.
    return json.loads(raw) if raw.strip() else {}


def _refusal(error: urllib.error.HTTPError) -> str:
    """ComfyUI's own reason for refusing a prompt, from its 400 body: the
    error, then each node's errors with the node's class."""
    try:
        body = json.loads(error.read().decode("utf-8"))
    except Exception:
        return str(error)
    if not isinstance(body, dict):
        return str(error)

    def say(item: object) -> str:
        if not isinstance(item, dict) or not item.get("message"):
            return ""
        details = item.get("details")
        return f"{item['message']} ({details})" if details else str(item["message"])

    reasons = [say(body.get("error"))]
    node_errors = body.get("node_errors")
    for node_id, node in (node_errors.items() if isinstance(node_errors, dict) else []):
        if isinstance(node, dict):
            reasons += [f"{node.get('class_type')} (node {node_id}): {say(item)}" for item in node.get("errors") or []]
    return "; ".join(reason for reason in reasons if reason)[:2000] or str(error)


def cancel_prompt(prompt_id: str, port: int) -> None:
    base = f"http://127.0.0.1:{port}"
    try:
        _json(f"{base}/queue", data={"delete": [prompt_id]})
    except Exception as exc:
        print(f"[Durable job] Could not remove the pending prompt: {exc}", flush=True)
    try:
        queue = _json(f"{base}/queue")
        running = any(len(row) > 1 and row[1] == prompt_id for row in queue.get("queue_running", []))
    except Exception:
        # Unknown is treated as running: this container serves one input, so an
        # interrupt can only stop the render being abandoned.
        running = True
    if running:
        try:
            _json(f"{base}/interrupt", data={"prompt_id": prompt_id})
        except Exception as exc:
            print(f"[Durable job] Could not interrupt the running prompt: {exc}", flush=True)


def submit_and_watch(
    graph: dict[str, Any],
    port: int,
    on_progress: Callable[[float, str], None] | None = None,
) -> dict[str, Any]:
    """Keep the Modal input alive while ComfyUI executes, with bounded watchdogs."""
    from websocket import WebSocketTimeoutException, create_connection

    client_id = f"valryn_modal_{uuid.uuid4().hex[:12]}"
    socket = create_connection(
        f"ws://127.0.0.1:{port}/ws?clientId={client_id}",
        timeout=WEBSOCKET_HEARTBEAT_SECONDS,
    )
    prompt_id: str | None = None
    finished = False
    started = last_progress = time.monotonic()
    reported_progress = 0.02
    missing_since: float | None = None
    try:
        try:
            submitted = _json(
                f"http://127.0.0.1:{port}/prompt",
                data={"prompt": graph, "client_id": client_id},
                timeout=30,
            )
        except urllib.error.HTTPError as exc:
            # A graph ComfyUI cannot run is a 400 whose body says why (a node
            # that failed to load, a value not in a list); urllib drops it.
            raise RuntimeError(f"ComfyUI rejected the graph: {_refusal(exc)}") from exc
        if submitted.get("node_errors"):
            raise RuntimeError(f"ComfyUI rejected the graph: {submitted['node_errors']}")
        prompt_id = submitted.get("prompt_id")
        if not isinstance(prompt_id, str):
            raise RuntimeError("ComfyUI did not return a prompt id")

        while True:
            now = time.monotonic()
            if now - started >= WORKFLOW_TIMEOUT_SECONDS:
                raise TimeoutError("ComfyUI workflow exceeded the 45 minute ceiling")
            try:
                raw = socket.recv()
            except WebSocketTimeoutException as exc:
                queue = _json(f"http://127.0.0.1:{port}/queue", timeout=3)
                history = _json(f"http://127.0.0.1:{port}/history/{prompt_id}", timeout=3)
                record = history.get(prompt_id)
                if record:
                    status = (record.get("status") or {}).get("status_str")
                    if status == "error":
                        raise RuntimeError("ComfyUI reported an execution error")
                    if record.get("outputs"):
                        finished = True
                        return record["outputs"]
                queued = any(
                    len(row) > 1 and row[1] == prompt_id
                    for row in queue.get("queue_running", []) + queue.get("queue_pending", [])
                )
                if queued:
                    missing_since = None
                    if on_progress:
                        on_progress(reported_progress, "ComfyUI is working")
                    if now - last_progress >= STALL_TIMEOUT_SECONDS:
                        raise WorkflowStalled("ComfyUI made no progress for five minutes") from exc
                else:
                    missing_since = missing_since or now
                    if now - missing_since >= PROMPT_MISSING_TIMEOUT_SECONDS:
                        raise RuntimeError("ComfyUI lost the active prompt") from exc
                continue

            if not isinstance(raw, str):
                continue
            message = json.loads(raw)
            data = message.get("data") or {}
            if data.get("prompt_id") != prompt_id:
                continue
            kind = message.get("type")
            last_progress = time.monotonic()
            missing_since = None
            if kind == "progress" and on_progress:
                value, maximum = data.get("value"), data.get("max")
                if isinstance(value, (int, float)) and isinstance(maximum, (int, float)) and maximum > 0:
                    reported_progress = min(0.98, value / maximum)
                    on_progress(reported_progress, f"Sampling {value}/{maximum}")
            elif on_progress:
                on_progress(reported_progress, "ComfyUI is working")
            if kind == "execution_error":
                raise RuntimeError(f"ComfyUI execution error: {json.dumps(data)[:2000]}")
            if kind == "execution_success" or (kind == "executing" and data.get("node") is None):
                history = _json(f"http://127.0.0.1:{port}/history/{prompt_id}", timeout=30)
                record = history.get(prompt_id) or {}
                if not record.get("outputs"):
                    raise RuntimeError("ComfyUI completed without outputs")
                finished = True
                return record["outputs"]
    finally:
        if prompt_id and not finished:
            cancel_prompt(prompt_id, port)
        socket.close()
