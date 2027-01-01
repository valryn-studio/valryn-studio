"""Valryn Studio on Modal: headless ComfyUI behind an authenticated web proxy.

One GPU (NVIDIA RTX PRO 6000 Blackwell, sm_120), one job at a time, weights on a
persistent Volume.

Endpoints:
- job-control     : CPU submit/status/cancel/output/volume API.
- services.run_job: Durable GPU generation method with private ComfyUI.
- download-models : stage weights into the Volume.

The container builds no graphs. Graph builders are TypeScript and there is
exactly one set of them (see AGENTS.md); a second implementation here caused
silent divergence once and is not coming back.
"""

from __future__ import annotations

import json
import copy
import base64
import os
import shutil
import subprocess
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import modal

from valryn_h3 import comfy_backend
from valryn_h3 import durable_job
from valryn_h3 import hf
from valryn_h3 import node_patches
from valryn_h3.config import (
    AUK_NODE_COMMIT,
    AUK_NODE_REPO,
    AUK_PACKAGES,
    BREEZE_TTS_NODE_COMMIT,
    BREEZE_TTS_NODE_REPO,
    BREEZE_TTS_PACKAGES,
    COMFY_COMMIT,
    DRAMA3_TTS_NODE_COMMIT,
    DRAMA3_TTS_NODE_REPO,
    DRAMA3_TTS_PACKAGES,
    FOLEY_DIFFUSERS,
    FOLEY_NODE_COMMIT,
    FOLEY_NODE_REPO,
    FOLEY_PACKAGES,
    FOLEY_TIMM,
    HF_CACHE_ROOT,
    QWEN_TTS_NODE_COMMIT,
    QWEN_TTS_NODE_ENTRY,
    QWEN_TTS_NODE_REPO,
    QWEN_TTS_PACKAGE,
    QWEN_TTS_TRANSFORMERS,
    GPU_MAX_CONTAINERS,
    GPU_SCALEDOWN_WINDOW_SECONDS,
    MODAL_APP_NAME,
    MODAL_VOLUME_NAME,
)
from valryn_h3.runtime import (
    EXPECTED_CAPABILITY,
    PYTORCH_CUDA_INDEX,
    PYTORCH_VERSION,
    TARGET_GPU,
    TORCHAUDIO_VERSION,
    TORCHVISION_VERSION,
    verify_gpu_runtime,
)

# Modal Volume definition for Valryn Studio
valryn_volume = modal.Volume.from_name(MODAL_VOLUME_NAME, create_if_missing=True)
job_progress = modal.Dict.from_name(f"{MODAL_APP_NAME}-job-progress", create_if_missing=True)
# A render's outputs wait here, on the one Volume, until the app holds its own
# copy and releases the job, so a dropped download never means paying again.
JOB_OUTPUT_ROOT = "/models/.valryn/jobs"

# The weight manifest, `config/models.json`, is what both installers read: the
# local downloader and the staging below. It has to be inside the container, so
# every image that touches weights adds it at MANIFEST_REMOTE. Resolved from
# this file rather than from the working directory, because `modal run` and
# `modal deploy` are started from `modal/` and from the repository root alike.
MANIFEST_LOCAL = str(Path(__file__).resolve().parent.parent / "config" / "models.json")
MANIFEST_REMOTE = "/root/models.json"

# Lightweight CPU Image for Downloading Weights
download_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("huggingface-hub==1.26.0", "hf-xet")
    .env({"HF_XET_HIGH_PERFORMANCE": "1"})
    .add_local_python_source("valryn_h3")
    .add_local_file(MANIFEST_LOCAL, MANIFEST_REMOTE)
)

# Web image for the CPU status endpoint. `@modal.fastapi_endpoint` needs fastapi
# present *in the container*; having it in requirements.txt only satisfies the
# local client, which is why check-status previously failed to deploy and never
# appeared in the app. `valryn_h3.hf` imports huggingface_hub lazily inside
# download_models(), so this image does not need the hub or its 200 MB of deps.
status_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("fastapi[standard]==0.115.6")
    .add_local_python_source("valryn_h3")
    .add_local_file(MANIFEST_LOCAL, MANIFEST_REMOTE)
)

FOLEY_NODE_DIR = "/root/comfy/ComfyUI/custom_nodes/ComfyUI-HunyuanVideo-Foley"
QWEN_TTS_NODE_DIR = "/root/comfy/ComfyUI/custom_nodes/ComfyUI-Qwen-TTS"
BREEZE_TTS_NODE_DIR = "/root/comfy/ComfyUI/custom_nodes/ComfyUI-Breeze-TTS-2"
DRAMA3_TTS_NODE_DIR = "/root/comfy/ComfyUI/custom_nodes/ComfyUI-RH-Drama-3"
# AuK's repository sits beside ComfyUI; its node folder is linked into custom_nodes/.
AUK_DIR = "/root/comfy/AuK"
AUK_NODE_DIR = "/root/comfy/ComfyUI/custom_nodes/ComfyUI-AuK"

# CUDA 13.0 GPU image for the target GPU (VALRYN_GPU at deploy time, RTX PRO
# 6000 / sm_120 by default). Attention is comfy-kitchen, which ComfyUI's own
# requirements install prebuilt; nothing is compiled here.
gpu_image = (
    modal.Image.from_registry(
        "nvidia/cuda:13.0.2-devel-ubuntu24.04",
        add_python="3.11",
    )
    .entrypoint([])
    .apt_install(
        "git",
        "ffmpeg",
        "libgl1",
        "libglib2.0-0",
        # gcc for Triton, which compiles small launchers at run time.
        "build-essential",
    )
    .pip_install("comfy-cli==1.13.0")
    .run_commands("comfy --skip-prompt install --fast-deps --nvidia")
    .run_commands(
        f"git -C /root/comfy/ComfyUI fetch --depth 1 origin {COMFY_COMMIT}",
        f"git -C /root/comfy/ComfyUI checkout --detach {COMFY_COMMIT}",
        "python -m pip install -r /root/comfy/ComfyUI/requirements.txt",
    )
    .pip_install(
        f"torch=={PYTORCH_VERSION}",
        f"torchvision=={TORCHVISION_VERSION}",
        index_url=PYTORCH_CUDA_INDEX,
    )
    .run_commands(
        f"python -m pip install --no-deps torchaudio=={TORCHAUDIO_VERSION} --index-url {PYTORCH_CUDA_INDEX}",
    )
    # Audio: phazei's Hunyuan Video Foley (sound) and flybirdxx's Qwen3-TTS
    # (speech), both pinned, with the official qwen-tts package. Foley's
    # diffusers goes in here without its deps, as the Local install does, and
    # its other packages in their own layer below. Music (ACE Music Flash, YuE2) is ComfyUI's
    # own nodes.
    .run_commands(
        f"git clone {FOLEY_NODE_REPO} {FOLEY_NODE_DIR}",
        f"git -C {FOLEY_NODE_DIR} checkout --detach {FOLEY_NODE_COMMIT}",
        f"python -m pip install --no-deps {FOLEY_DIFFUSERS}",
        f"python -m pip install --no-deps {QWEN_TTS_PACKAGE}",
        f"python -m pip install sox==1.5.0 onnxruntime==1.30.0 {QWEN_TTS_TRANSFORMERS}",
        f"git clone {QWEN_TTS_NODE_REPO} {QWEN_TTS_NODE_DIR}",
        f"git -C {QWEN_TTS_NODE_DIR} checkout --detach {QWEN_TTS_NODE_COMMIT}",
    )
    # Speech and voice: Breeze TTS 2 and AuK, at the commits Local runs, on
    # the transformers pinned above (neither moves it).
    .run_commands(
        f"git clone {BREEZE_TTS_NODE_REPO} {BREEZE_TTS_NODE_DIR}",
        f"git -C {BREEZE_TTS_NODE_DIR} checkout --detach {BREEZE_TTS_NODE_COMMIT}",
        f"python -m pip install {BREEZE_TTS_PACKAGES}",
        f"git clone {AUK_NODE_REPO} {AUK_DIR}",
        f"git -C {AUK_DIR} checkout --detach {AUK_NODE_COMMIT}",
        f"python -m pip install --no-deps -e {AUK_DIR}",
        f"python -m pip install {AUK_PACKAGES}",
        f"ln -s {AUK_DIR}/comfyui/ComfyUI-AuK {AUK_NODE_DIR}",
    )
    # Foley's other imports: timm, which nothing above installs, without its
    # deps (ComfyUI has them), then omegaconf and loguru, which AuK's packages
    # also bring, so Foley does not depend on AuK. A layer of its own after the
    # speech nodes, so changing it rebuilds none of them.
    .run_commands(
        f"python -m pip install --no-deps {FOLEY_TIMM}",
        f"python -m pip install {FOLEY_PACKAGES}",
    )
    # Speech: Fish Audio Drama 3, FP8. A layer of its own after the others, so
    # adding it rebuilds none of them.
    .run_commands(
        f"git clone {DRAMA3_TTS_NODE_REPO} {DRAMA3_TTS_NODE_DIR}",
        f"git -C {DRAMA3_TTS_NODE_DIR} checkout --detach {DRAMA3_TTS_NODE_COMMIT}",
        f"python -m pip install {DRAMA3_TTS_PACKAGES}",
    )
    .pip_install("websocket-client==1.9.0")
    # Qwen3-TTS's decoder as Local runs it; unpatched, long cloned lines click.
    # Last, so it rebuilds nothing above. A container imports this file too, but
    # has no manifest and builds no image.
    .run_commands(
        *([node_patches.patch_command(QWEN_TTS_NODE_ENTRY, QWEN_TTS_NODE_DIR)] if modal.is_local() else [])
    )
    .env({
        "TORCHINDUCTOR_COMPILE_THREADS": "1",
        # Encoders a node fetches from Hugging Face land on the Volume, so a
        # cold container finds them instead of paying GPU time to fetch again.
        "HF_HOME": HF_CACHE_ROOT,
        # The container validates its GPU against the target it was built for.
        "VALRYN_GPU": TARGET_GPU,
    })
    .add_local_python_source("valryn_h3")
)

app = modal.App(MODAL_APP_NAME)


def _get_gpu_vram_telemetry() -> dict[str, Any]:
    """Live VRAM from nvidia-smi. Reported, never inferred."""
    try:
        smi = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.used,memory.total,memory.free",
             "--format=csv,noheader,nounits"],
            text=True,
        ).strip()
        parts = [x.strip() for x in smi.split(",")]
        used_mb, total_mb, free_mb = [float(x) for x in parts[1:4]]
        return {
            "device_name": parts[0],
            "used_gb": round(used_mb / 1024, 2),
            "total_gb": round(total_mb / 1024, 2),
            "free_gb": round(free_mb / 1024, 2),
        }
    except Exception as exc:
        return {"device_name": "unknown", "error": str(exc)}


@app.function(
    name="download-models",
    image=download_image,
    volumes={"/models": valryn_volume},
    timeout=6 * 60 * 60,
)
def download_models(packs: str = "") -> None:
    """Stage the weights of the chosen packs into the valryn-studio volume.

    `packs` is a comma-separated list of pack ids from `config/models.json`;
    empty means every pack. Whatever is asked for, the manifest's `required`
    packs are staged too, and a pack brings what it `requires` with it, so a
    selection can never put a checkpoint on the Volume that nothing can run.

        modal run modal_app.py::download_models
        modal run modal_app.py::download_models --packs video,speech

    Idempotent: a weight already on the Volume and valid is skipped, so adding
    a pack later stages only what it adds.
    """
    selected = [p.strip() for p in packs.split(",") if p.strip()] or None
    print(f"Checking and downloading weights to volume: {MODAL_VOLUME_NAME}...", flush=True)
    staged = hf.stage(selected)
    valryn_volume.commit()
    missing = hf.verify_models(selected)
    if missing:
        raise RuntimeError(
            f"Staging finished but {len(missing)} weight(s) are still missing or invalid: "
            + ", ".join(missing)
        )
    print(f"Volume '{MODAL_VOLUME_NAME}' holds packs {', '.join(staged)} and is ready for inference.", flush=True)



def _volume_status() -> dict[str, Any]:
    """Report what is on the Volume, on CPU, without waking the GPU container.

    Deliberately narrow. This function cannot see the GPU container — a separate
    replica entirely — so it answers exactly one question: are the weights on
    disk? It reports nothing about ComfyUI's liveness, its custom nodes, or VRAM,
    and the caller must not synthesise those from a successful response.
    """
    try:
        valryn_volume.reload()
    except Exception:
        pass

    # Every manifest entry, reported by its manifest id rather than its
    # filename: all three Qwen3-TTS folders are proven by a file called
    # `model.safetensors`, so a filename key made any one of them present mean
    # all three were.
    entries = hf.manifest_entries(None)
    models_status = [hf.entry_status(entry) for entry in entries]
    present_count = sum(1 for row in models_status if row["present"])

    # What the GPU container wrote down the last time it booted. Reported with
    # its timestamp and never rewritten here: this replica measured none of it.
    boot_record = None
    try:
        record_path = Path("/models/.valryn/boot_record.json")
        if record_path.is_file():
            boot_record = json.loads(record_path.read_text(encoding="utf-8"))
    except Exception:
        boot_record = None

    return {
        "ok": True,
        "scope": "volume-only",
        "boot_record": boot_record,
        "app": MODAL_APP_NAME,
        "volume": MODAL_VOLUME_NAME,
        "volume_mounted": Path(hf.MODELS_ROOT).exists(),
        "present_count": present_count,
        "total_count": len(models_status),
        "all_models_present": present_count == len(models_status),
        "models": models_status,
    }



class _ServicesBase:
    """Headless ComfyUI on a single Blackwell GPU."""

    port: int = 8188

    @modal.enter(snap=True)
    def prepare_snapshot(self) -> None:
        """CPU memory snapshot setup."""
        comfy_backend.symlink_models(source="/models")
        Path(comfy_backend.INPUT_ROOT).mkdir(parents=True, exist_ok=True)
        print("[Snapshot] Memory setup initialized.", flush=True)

    @modal.enter(snap=False)
    def boot(self) -> None:
        """Boot the GPU runtime, verify the arch matches, start headless ComfyUI."""
        start_time = time.perf_counter()
        runtime = verify_gpu_runtime()
        print(f"[GPU Runtime] Active: {runtime}", flush=True)

        # Hard failure, not a warning. An arch mismatch means every kernel falls
        # back to PTX JIT: the run still succeeds and still bills, roughly 8x
        # slower, which is exactly how a 44s still image got paid for as if it
        # were correct. With one supported GPU there is no benign mismatch left.
        if not runtime.get("arch_match"):
            raise RuntimeError(
                f"GPU arch mismatch: {runtime.get('compatibility_error')} "
                f"Expected {TARGET_GPU} ({EXPECTED_CAPABILITY})."
            )

        comfy_backend.symlink_models(source="/models")
        Path(comfy_backend.INPUT_ROOT).mkdir(parents=True, exist_ok=True)

        self.comfy_process = comfy_backend.start_comfyui(self.port)
        comfy_backend.wait_for_server(self.port)

        self._write_boot_record(runtime, start_time)

        boot_elapsed = time.perf_counter() - start_time
        # Reported once, with the first job this container runs, as its warm-up cost.
        self.unreported_boot_seconds = boot_elapsed
        # The app prices every second at this GPU's rate.
        self.gpu_name = runtime.get("gpu")
        print(f"[Ready] ComfyUI up in {boot_elapsed:.2f}s (boot_seconds={boot_elapsed:.2f})", flush=True)

    def _write_boot_record(self, runtime: dict[str, Any], boot_started_at: float) -> None:
        """Record what this container actually has, for the CPU status probe.

        The status endpoint runs on a 0.25-core replica that cannot see this one,
        so it has always had to answer "are the nodes there?" with "unchecked".
        The container itself can answer it for free — ComfyUI is already up and
        /object_info is a local call - so it writes down what it saw and commits
        it to the Volume. The status endpoint then reports a measurement with a
        timestamp on it rather than a guess: verified as of the last boot, which
        is a different and weaker claim than verified now, and is labelled that
        way all the way up into the UI.
        """
        record_path = Path("/models/.valryn/boot_record.json")
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{self.port}/object_info", timeout=60
            ) as response:
                object_info = json.load(response)

            try:
                with urllib.request.urlopen(
                    f"http://127.0.0.1:{self.port}/system_stats", timeout=30
                ) as response:
                    system_stats = json.load(response)
            except Exception:
                system_stats = {}

            record = {
                "recorded_at": datetime.now(timezone.utc).isoformat(),
                # Monotonic wall time from the restored container entering its
                # GPU boot hook through ComfyUI readiness and boot-record
                # inspection. Unlike the caller's HTTP wait, this excludes the
                # time Modal spent waiting for capacity before a container
                # existed and is therefore the billed cold-start measurement.
                "boot_seconds": time.perf_counter() - boot_started_at,
                "comfyui_version": (system_stats.get("system") or {}).get("comfyui_version"),
                # `verify_gpu_runtime` returns this as "gpu"; reading
                # "device_name" recorded a null on every boot, which the honesty
                # rule then faithfully reported as unmeasured. It was measured.
                "gpu_name": runtime.get("gpu"),
                "gpu_capability": runtime.get("capability"),
                "nodes": sorted(object_info.keys()),
            }

            record_path.parent.mkdir(parents=True, exist_ok=True)
            record_path.write_text(json.dumps(record), encoding="utf-8")
            valryn_volume.commit()
            print(f"[Boot record] {len(record['nodes'])} nodes recorded to the Volume.", flush=True)
        except Exception as exc:
            # A missing record means the status probe says "unverified", which is
            # the honest answer and the behaviour that already existed. It is
            # never a reason to fail a boot the GPU has already paid for.
            print(f"[Boot record] Skipped: {exc}", flush=True)

    @modal.exit()
    def stop(self) -> None:
        if hasattr(self, "comfy_process") and self.comfy_process.poll() is None:
            self.comfy_process.terminate()



@app.cls(
    image=gpu_image,
    gpu=TARGET_GPU,
    volumes={"/models": valryn_volume},
    timeout=60 * 60,
    startup_timeout=20 * 60,
    scaledown_window=GPU_SCALEDOWN_WINDOW_SECONDS,
    max_containers=GPU_MAX_CONTAINERS,
    enable_memory_snapshot=True,
)
@modal.concurrent(max_inputs=1)
class services(_ServicesBase):
    @modal.method()
    def run_job(self, job_id: str, graph: dict[str, Any], inputs: dict[str, bytes]) -> dict[str, Any]:
        """Own one render for its full lifetime so Modal can reschedule it safely."""
        job_id = durable_job.validate_job_id(job_id)
        previous = job_progress.get(job_id) or {}
        attempt = int(previous.get("attempt") or 0) + 1
        call_id = previous.get("call_id")
        gpu_name = getattr(self, "gpu_name", None)
        timing = durable_job.GpuAttemptTiming(previous.get("gpu_attempts") or [], attempt, gpu=gpu_name)
        boots = list(previous.get("boots") or [])
        boot_seconds = getattr(self, "unreported_boot_seconds", None)
        if boot_seconds is not None:
            self.unreported_boot_seconds = None
            boots.append({"attempt": attempt, "boot_seconds": boot_seconds, "gpu": gpu_name})

        def control_metadata() -> dict[str, Any]:
            current = job_progress.get(job_id) or {}
            return {
                "attempt": attempt,
                "call_id": current.get("call_id") or call_id,
                "gpu_attempts": timing.snapshot(),
                "boots": boots,
            }
        work_graph = copy.deepcopy(graph)
        staged, staged_paths = durable_job.stage_inputs(inputs, comfy_backend.INPUT_ROOT)
        durable_job.rewrite_staged_names(work_graph, staged)
        durable_job.validate_graph(work_graph, set(staged.values()))
        output_dir = Path(JOB_OUTPUT_ROOT) / job_id
        comfy_outputs: list[Path] = []

        def progress(value: float, message: str) -> None:
            job_progress.put(job_id, {
                "status": "running",
                "progress": value,
                "message": message,
                **control_metadata(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
            })

        job_progress.put(job_id, {
            "status": "running",
            "progress": 0.02,
            "message": "GPU worker started" if attempt == 1 else f"GPU worker restarted (attempt {attempt})",
            **control_metadata(),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        try:
            outputs = durable_job.submit_and_watch(work_graph, self.port, progress)
            persisted, comfy_outputs = durable_job.persist_outputs(outputs, comfy_backend.OUTPUT_ROOT, output_dir, job_id)
            # Also keeps whatever the job fetched into the Hugging Face cache.
            valryn_volume.commit()
            result = {"status": "completed", "outputs": persisted}
            timing.finish()
            job_progress.put(job_id, {
                "status": "completed",
                "progress": 1.0,
                "message": "Output ready",
                "result": result,
                **control_metadata(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
            })
            return result
        except Exception as exc:
            timing.finish()
            job_progress.put(job_id, {
                "status": "failed",
                "progress": 0,
                "error": str(exc)[:2000],
                **control_metadata(),
                "updated_at": datetime.now(timezone.utc).isoformat(),
            })
            if isinstance(exc, durable_job.WorkflowStalled):
                if self.comfy_process.poll() is None:
                    self.comfy_process.terminate()
                    self.comfy_process.wait(timeout=15)
                self.comfy_process = comfy_backend.start_comfyui(self.port)
                comfy_backend.wait_for_server(self.port)
            raise
        finally:
            for staged_path in staged_paths:
                staged_path.unlink(missing_ok=True)
            # The durable copies are the outputs now; ComfyUI's own files would pile up in the warm container.
            for source in comfy_outputs:
                source.unlink(missing_ok=True)


def _decode_job_request(payload: dict[str, Any]) -> tuple[str, dict[str, Any], dict[str, bytes]]:
    job_id = payload.get("job_id")
    graph = payload.get("graph")
    encoded = payload.get("inputs", {})
    if not isinstance(job_id, str) or not isinstance(graph, dict) or not isinstance(encoded, dict):
        raise ValueError("job_id, graph, and inputs are required")
    job_id = durable_job.validate_job_id(job_id)
    inputs: dict[str, bytes] = {}
    total = 0
    # Each file's text is dropped as its bytes are read: this container serves many requests in 2 GB.
    for name in list(encoded):
        value = encoded.pop(name)
        if not isinstance(name, str) or not isinstance(value, str):
            raise ValueError("invalid staged input")
        raw = base64.b64decode(value, validate=True)
        total += len(raw)
        if total > durable_job.MAX_STAGED_INPUT_BYTES:
            raise ValueError("staged inputs exceed the 256 MiB request limit")
        inputs[name] = raw
    # Refused here, on the CPU: run_job checks again, but only after a billed GPU container has started.
    durable_job.validate_graph(graph, set(inputs))
    return job_id, graph, inputs


def _job_state(job_id: str, progress_store: Any, call_result: Any) -> dict[str, Any] | None:
    """A job's recorded state, settled from its durable call when the record lags.

    The worker writes its final record, with the attempt's completed timing,
    before its call returns. A record read just before that write is stale by
    the time the call has a result, so the record is read again then; writing
    the stale copy back would mark the finished attempt incomplete and lose its cost.
    """
    value = progress_store.get(job_id)
    if not value:
        return None
    call_id = value.get("call_id")
    if not isinstance(call_id, str) or value.get("status") in {"completed", "failed", "canceled", "released"}:
        return value
    try:
        result = call_result(call_id)
    except TimeoutError:
        return value
    except Exception as exc:
        value = {**value, "status": "failed", "error": str(exc)[:2000],
                 "updated_at": datetime.now(timezone.utc).isoformat()}
        progress_store.put(job_id, value)
        return value
    if not isinstance(result, dict):
        return value
    fresh = progress_store.get(job_id) or value
    if fresh.get("status") in {"completed", "failed", "canceled", "released"}:
        return fresh
    value = {**fresh, "status": "completed", "progress": 1.0, "message": "Output ready", "result": result,
             "updated_at": datetime.now(timezone.utc).isoformat()}
    progress_store.put(job_id, value)
    return value


def _release_job(job_id: str, progress_store: Any, output_root: str, commit: Any) -> dict[str, Any]:
    """Drop a finished job's committed outputs once the app holds its own copy.

    A tombstone replaces the record rather than deleting it, so a late or
    replayed submit for this UUID is refused instead of starting a new render.
    """
    record = progress_store.get(job_id) or {}
    if record.get("status") in {"pending", "running"}:
        raise RuntimeError("job is still active and cannot be released")
    output_dir = Path(output_root) / job_id
    if output_dir.exists():
        shutil.rmtree(output_dir)
        commit()
    if record:
        progress_store.put(job_id, {
            "status": "released",
            "progress": 1.0 if record.get("status") in {"completed", "released"} else 0,
            "attempt": record.get("attempt", 0),
            "gpu_attempts": record.get("gpu_attempts", []),
            "boots": record.get("boots", []),
            "call_id": record.get("call_id"),
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
    return {"status": "released", "job_id": job_id}


def _claim_and_spawn_job(
    job_id: str,
    graph: dict[str, Any],
    inputs: dict[str, bytes],
    progress_store: Any,
    spawn_job: Any,
) -> dict[str, Any]:
    """Atomically claim a UUID and remove the claim if Modal cannot start it."""
    existing = progress_store.get(job_id) or {}
    existing_call = existing.get("call_id")
    if isinstance(existing_call, str):
        if existing.get("status") in {"failed", "canceled"}:
            raise RuntimeError("job id already belongs to a finished unsuccessful call")
        if existing.get("status") == "released":
            raise RuntimeError("job id was already completed and released")
        return {"call_id": existing_call, "job_id": job_id, "reused": True}
    if existing:
        raise RuntimeError("job submission is already in progress")

    claim = {
        "status": "pending",
        "progress": 0,
        "attempt": 0,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    if not progress_store.put(job_id, claim, skip_if_exists=True):
        concurrent = progress_store.get(job_id) or {}
        concurrent_call = concurrent.get("call_id")
        if isinstance(concurrent_call, str):
            return {"call_id": concurrent_call, "job_id": job_id, "reused": True}
        raise RuntimeError("job submission is already in progress")

    try:
        call = spawn_job(job_id, graph, inputs)
    except Exception:
        progress_store.pop(job_id, None)
        raise

    current = progress_store.get(job_id) or claim
    progress_store.put(job_id, {
        **current,
        "status": current.get("status", "pending"),
        "progress": current.get("progress", 0),
        "attempt": current.get("attempt", 0),
        "call_id": call.object_id,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    })
    return {"call_id": call.object_id, "job_id": job_id}


@app.function(
    name="job-control",
    image=status_image,
    volumes={"/models": valryn_volume},
    cpu=0.25,
    memory=2048,
    scaledown_window=10,
    timeout=15 * 60,
    max_containers=2,
)
@modal.asgi_app(label="valryn-studio-job-control", requires_proxy_auth=True)
@modal.concurrent(max_inputs=20)
def job_control():
    """One CPU-only API for all job control and Volume inspection."""
    from fastapi import FastAPI, HTTPException
    from fastapi.responses import FileResponse

    api = FastAPI()

    @api.get("/status")
    def status() -> dict[str, Any]:
        return _volume_status()

    @api.post("/jobs")
    def submit(payload: dict[str, Any]) -> dict[str, Any]:
        try:
            job_id, graph, inputs = _decode_job_request(payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        try:
            return _claim_and_spawn_job(
                job_id,
                graph,
                inputs,
                job_progress,
                lambda claimed_id, claimed_graph, claimed_inputs: services().run_job.spawn(
                    claimed_id, claimed_graph, claimed_inputs
                ),
            )
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=503, detail="Modal could not start the job") from exc

    @api.get("/jobs/{job_id}")
    def job_state(job_id: str) -> dict[str, Any]:
        try:
            job_id = durable_job.validate_job_id(job_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        value = _job_state(job_id, job_progress, lambda call_id: modal.FunctionCall.from_id(call_id).get(timeout=0))
        if not value:
            raise HTTPException(status_code=404, detail="job not found")
        return value

    @api.post("/jobs/{job_id}/cancel")
    def cancel(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            job_id = durable_job.validate_job_id(job_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        call_id = payload.get("call_id")
        if not isinstance(call_id, str):
            raise HTTPException(status_code=400, detail="call_id is required")
        recorded = job_progress.get(job_id) or {}
        if recorded.get("call_id") != call_id:
            raise HTTPException(status_code=409, detail="call_id does not belong to this job")
        modal.FunctionCall.from_id(call_id).cancel()
        job_progress.put(job_id, {
            **recorded,
            "status": "canceled",
            "progress": 0,
            "updated_at": datetime.now(timezone.utc).isoformat(),
        })
        return {"status": "canceled"}

    @api.delete("/jobs/{job_id}")
    def release(job_id: str) -> dict[str, Any]:
        try:
            job_id = durable_job.validate_job_id(job_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        valryn_volume.reload()
        try:
            return _release_job(job_id, job_progress, JOB_OUTPUT_ROOT, valryn_volume.commit)
        except RuntimeError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @api.get("/jobs/{job_id}/outputs/{filename}")
    def output(job_id: str, filename: str):
        try:
            job_id = durable_job.validate_job_id(job_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        valryn_volume.reload()
        root = (Path(JOB_OUTPUT_ROOT) / job_id).resolve()
        target = (root / filename).resolve()
        if target.parent != root or not target.is_file():
            raise HTTPException(status_code=404, detail="output not found")
        return FileResponse(target)

    return api
