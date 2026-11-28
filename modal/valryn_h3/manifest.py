"""The weight manifest, read from `config/models.json`.

This is the same file `src/server/comfy/manifest.ts` reads, and it is the only
record of what a backend needs. Modal used to keep its own parallel list of the
same 23 weights in `hf.py`, restating every repo, path and filename; the two
drifted in a way that mattered — the TypeScript side resolved `/main/` while
this side pinned commits, so a local install and the Volume could hold
different weights under one filename.

The file is added to the download image by `modal_app.py`, so it is present at
`MANIFEST_PATH` inside the container.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any, Iterable

# Inside the container; `modal_app.py` adds the file here. Overridable so the
# tests can read the real manifest out of the checkout.
MANIFEST_PATH = os.environ.get("VALRYN_MANIFEST", "/root/models.json")

# The checkout layout, for `modal run` from `modal/` and for the tests.
_REPO_FALLBACK = Path(__file__).resolve().parents[2] / "config" / "models.json"


def manifest_path() -> Path:
    primary = Path(MANIFEST_PATH)
    if primary.is_file():
        return primary
    if _REPO_FALLBACK.is_file():
        return _REPO_FALLBACK
    raise FileNotFoundError(
        f"No weight manifest at {primary} or {_REPO_FALLBACK}. "
        "The download image must add config/models.json."
    )


def load_manifest(path: str | Path | None = None) -> dict[str, Any]:
    """Read and shape-check the manifest.

    Validated rather than trusted: this runs in a container staging tens of
    gigabytes, and a manifest missing a `revision` would otherwise stage
    whatever `main` happens to be that day.
    """
    data = json.loads(Path(path or manifest_path()).read_text(encoding="utf-8"))
    if data.get("format") != 2:
        raise ValueError(f"Unsupported manifest format {data.get('format')!r}; expected 2.")
    packs = data.get("packs") or []
    models = data.get("models") or []
    if not packs or not models:
        raise ValueError("Manifest has no packs or no models.")

    pack_ids = {p["id"] for p in packs}
    for pack in packs:
        for dep in pack.get("requires", []):
            if dep not in pack_ids:
                raise ValueError(f"Pack {pack['id']!r} requires {dep!r}, which is not a pack.")
    for model in models:
        for field in ("id", "pack", "kind", "directory", "repo", "revision", "size_bytes"):
            if not model.get(field):
                raise ValueError(f"Model {model.get('id')!r} is missing {field!r}.")
        if model["pack"] not in pack_ids:
            raise ValueError(f"Model {model['id']!r} names pack {model['pack']!r}, which is not a pack.")
        if model["kind"] == "file":
            for field in ("filename", "repo_path", "sha256"):
                if not model.get(field):
                    raise ValueError(f"File entry {model['id']!r} is missing {field!r}.")
        elif model["kind"] == "folder":
            if not model.get("key_file"):
                raise ValueError(f"Folder entry {model['id']!r} is missing 'key_file'.")
        else:
            raise ValueError(f"Model {model['id']!r} has unknown kind {model['kind']!r}.")
    return data


def resolve_packs(selected: Iterable[str] | None, manifest: dict[str, Any]) -> list[str]:
    """The packs a selection actually stages, in manifest order.

    Every `required` pack is included whatever was asked for, and a pack brings
    its `requires` with it: staging References without Video would put a 19.5 GB
    checkpoint on the Volume that nothing can run. `None` means every pack.
    """
    packs = manifest["packs"]
    by_id = {p["id"]: p for p in packs}
    if selected is None:
        return [p["id"] for p in packs]

    chosen: set[str] = {p["id"] for p in packs if p.get("required")}

    def walk(pack_id: str) -> None:
        if pack_id in chosen:
            return
        if pack_id not in by_id:
            raise ValueError(f"No pack named {pack_id!r}. Known: {', '.join(by_id)}.")
        chosen.add(pack_id)
        for dep in by_id[pack_id].get("requires", []):
            walk(dep)

    for pack_id in selected:
        walk(pack_id)
    return [p["id"] for p in packs if p["id"] in chosen]


def image_nodes() -> set[str]:
    """The custom nodes this deployment's image pins, as `owner/name`: each
    `<X>_NODE_REPO` in `config.py`, the constants `modal_app.py` installs."""
    from valryn_h3 import config

    return {
        value.removeprefix("https://github.com/").removesuffix(".git").lower()
        for key, value in vars(config).items()
        if key.endswith("_NODE_REPO") and isinstance(value, str)
    }


def modal_packs(selected: Iterable[str] | None, manifest: dict[str, Any], nodes: set[str] | None = None) -> list[str]:
    """The packs a Volume staging covers: `resolve_packs` less those this image cannot run.

    A pack lists the custom nodes its graphs load (`nodes`); one whose nodes
    the image does not pin has no route here, so staging it would put
    gigabytes on the Volume that nothing reads. Naming one is an error rather
    than a silent skip. No pack names a provider.
    """
    have = image_nodes() if nodes is None else {node.lower() for node in nodes}
    chosen = resolve_packs(selected, manifest)
    unrun = {
        p["id"] for p in manifest["packs"]
        if any(node.lower() not in have for node in p.get("nodes", []))
    }
    named = [pack for pack in (selected or []) if pack in unrun]
    if named:
        raise ValueError(f"This Modal image lacks the custom nodes the {', '.join(named)} pack needs; add them to config.py and redeploy first.")
    return [pack for pack in chosen if pack not in unrun]


def models_for_packs(selected: Iterable[str] | None, manifest: dict[str, Any]) -> list[dict[str, Any]]:
    chosen = set(resolve_packs(selected, manifest))
    return [m for m in manifest["models"] if m["pack"] in chosen]


def file_specs(models: Iterable[dict[str, Any]]) -> list[tuple[str, str, str, str, str]]:
    """(repo, repo_path, directory, filename, revision) for each single-file weight."""
    return [
        (m["repo"], m["repo_path"], m["directory"], m["filename"], m["revision"])
        for m in models
        if m["kind"] == "file"
    ]


def snapshot_specs(models: Iterable[dict[str, Any]]) -> list[tuple[str, Any, Any, str, str, str]]:
    """(repo, allow, ignore, directory, key_file, revision) for each whole-folder model.

    `allow` and `ignore` come from the manifest because they are what keeps the
    download to what the node reads: BigVGAN's repo carries 1.4 GB of training
    optimizer state that `from_pretrained` never opens. A folder's `links` are
    not applied here: the Volume stages those files as plain copies.
    """
    return [
        (m["repo"], m.get("allow"), m.get("ignore"), m["directory"], m["key_file"], m["revision"])
        for m in models
        if m["kind"] == "folder"
    ]
