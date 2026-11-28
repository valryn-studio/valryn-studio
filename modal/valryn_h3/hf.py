"""Hugging Face staging for the Modal Volume, driven by `config/models.json`.

Idempotent: every weight is skipped when it is already on the Volume and valid,
so a pack added later stages only what it adds. What to stage comes from the
manifest (`manifest.py`) rather than from a list kept here — the parallel list
this module used to hold drifted from the TypeScript one it mirrored, and the
drift that mattered was the revision: the app resolved `/main/` while this side
pinned commits.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any, Iterable

from valryn_h3.manifest import (
    file_specs,
    load_manifest,
    modal_packs,
    snapshot_specs,
)

MODELS_ROOT = "/models"
SCRATCH_ROOT = "/root/hf-downloads"


def safetensors_header_ok(path: str | Path) -> bool:
    """Validate that the safetensors file has a valid 8-byte header and parseable JSON."""
    p = Path(path)
    if not p.is_file() or p.stat().st_size < 8:
        return False
    try:
        with open(p, "rb") as f:
            header_size = int.from_bytes(f.read(8), "little")
            if header_size <= 0 or header_size > p.stat().st_size - 8:
                return False
            raw_json = f.read(header_size)
            header = json.loads(raw_json.decode("utf-8"))
            return isinstance(header, dict)
    except Exception:
        return False


def snapshot_present(folder: str, key_file: str, models_root: str = MODELS_ROOT) -> bool:
    key = Path(models_root) / folder / key_file
    if not key.is_file() or key.stat().st_size <= 1024 * 1024:
        return False
    return key.suffix != ".safetensors" or safetensors_header_ok(key)


def file_present(directory: str, filename: str, models_root: str = MODELS_ROOT) -> bool:
    target = Path(models_root) / directory / filename
    # A partially written safetensors file is worse than a missing one: it
    # passes an exists() check and then fails inside the sampler.
    return target.is_file() and target.stat().st_size > 1024 * 1024 and safetensors_header_ok(target)


def entry_present(entry: dict[str, Any], models_root: str = MODELS_ROOT) -> bool:
    """Whether one manifest entry is staged, by whichever test fits its kind."""
    if entry["kind"] == "file":
        return file_present(entry["directory"], entry["filename"], models_root)
    return snapshot_present(entry["directory"], entry["key_file"], models_root)


def entry_status(entry: dict[str, Any], models_root: str = MODELS_ROOT) -> dict[str, Any]:
    """One entry as the status endpoint reports it.

    Keyed by the manifest `id`, not by filename. All three Qwen3-TTS folders
    prove themselves with a file called `model.safetensors`, so a report keyed
    by filename collapsed them into one and called two of the three present
    whenever any one of them was.
    """
    name = entry["filename"] if entry["kind"] == "file" else entry["key_file"]
    present = entry_present(entry, models_root)
    size = 0
    if present:
        try:
            size = (Path(models_root) / entry["directory"] / name).stat().st_size
        except OSError:
            size = 0
    return {
        "id": entry["id"],
        "pack": entry["pack"],
        "filename": name,
        "directory": entry["directory"],
        "present": present,
        "size_bytes": size,
    }


def manifest_entries(packs: Iterable[str] | None = None) -> list[dict[str, Any]]:
    """The entries a Volume staging of these packs covers; `None` means every pack Modal runs."""
    manifest = load_manifest()
    chosen = set(modal_packs(packs, manifest))
    return [m for m in manifest["models"] if m["pack"] in chosen]


def download_models(
    packs: Iterable[str] | None = None,
    models_root: str = MODELS_ROOT,
    specs: list[tuple[str, str, str, str, str]] | None = None,
) -> None:
    """Download the single-file weights of the selected packs into the Volume."""
    from huggingface_hub import hf_hub_download

    if specs is None:
        specs = file_specs(manifest_entries(packs))

    for repo, source, folder, destination, revision in specs:
        destination_dir = Path(models_root) / folder
        destination_dir.mkdir(parents=True, exist_ok=True)
        destination_path = destination_dir / destination

        if destination_path.exists() and safetensors_header_ok(destination_path):
            print(f"[Present] {destination_path} ({destination_path.stat().st_size / 1024**3:.2f} GiB)", flush=True)
            continue
        if destination_path.exists():
            destination_path.unlink()

        print(f"[Downloading] {repo}@{revision}/{source} -> {destination_path}...", flush=True)
        Path(SCRATCH_ROOT).mkdir(parents=True, exist_ok=True)
        downloaded = hf_hub_download(
            repo_id=repo,
            filename=source,
            revision=revision,
            local_dir=SCRATCH_ROOT,
        )
        shutil.move(downloaded, destination_path)
        if not safetensors_header_ok(destination_path):
            destination_path.unlink(missing_ok=True)
            raise RuntimeError(f"Downloaded file failed validation: {destination_path}")
        gib = destination_path.stat().st_size / 1024**3
        print(f"[Completed] Saved {destination_path} ({gib:.2f} GiB)", flush=True)


def download_snapshots(
    packs: Iterable[str] | None = None,
    models_root: str = MODELS_ROOT,
    specs: list[tuple[str, Any, Any, str, str, str]] | None = None,
) -> None:
    """Stage whole model folders, moving the key file into place last.

    The key file goes last so an interrupted staging leaves the folder failing
    `snapshot_present`, and the next run restages it rather than handing a
    custom node a folder that is missing the weight it loads.
    """
    from huggingface_hub import snapshot_download

    if specs is None:
        specs = snapshot_specs(manifest_entries(packs))

    for repo, allow, ignore, folder, key_file, revision in specs:
        destination = Path(models_root) / folder
        if snapshot_present(folder, key_file, models_root):
            print(f"[Present] {destination}", flush=True)
            continue
        scratch = Path(SCRATCH_ROOT) / folder
        print(f"[Downloading] {repo}@{revision} -> {destination}...", flush=True)
        snapshot_download(repo_id=repo, revision=revision, local_dir=str(scratch),
                          allow_patterns=allow, ignore_patterns=ignore)
        shutil.rmtree(scratch / ".cache", ignore_errors=True)
        destination.mkdir(parents=True, exist_ok=True)
        for item in sorted(scratch.rglob("*"), key=lambda p: p.name == key_file):
            if item.is_file():
                target = destination / item.relative_to(scratch)
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(item), target)
        if not snapshot_present(folder, key_file, models_root):
            raise RuntimeError(f"Downloaded folder failed validation: {destination}")
        print(f"[Completed] {destination}", flush=True)


def stage(packs: Iterable[str] | None = None, models_root: str = MODELS_ROOT) -> list[str]:
    """Stage every weight of a pack selection. Returns the packs actually staged."""
    manifest = load_manifest()
    staged = modal_packs(packs, manifest)
    entries = manifest_entries(packs)
    total = sum(m["size_bytes"] for m in entries)
    print(f"Staging packs {', '.join(staged)} — {len(entries)} entries, {total / 1024**3:.2f} GiB", flush=True)
    download_models(packs, models_root, file_specs(entries))
    download_snapshots(packs, models_root, snapshot_specs(entries))
    return staged


def verify_models(packs: Iterable[str] | None = None, models_root: str = MODELS_ROOT) -> list[str]:
    """The paths of the selected packs' weights that are missing or invalid."""
    missing: list[str] = []
    for entry in manifest_entries(packs):
        if entry_present(entry, models_root):
            continue
        name = entry["filename"] if entry["kind"] == "file" else entry["key_file"]
        missing.append(str(Path(models_root) / entry["directory"] / name))
    return missing
