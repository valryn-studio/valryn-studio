"""Patches a custom node needs, applied while the image is built.

They are the `patches` of the node's entry in `config/models.json`, the ones the
bundled Local ComfyUI is installed with, so both run the same code. The build
stops when one does not match exactly once: a node that quietly kept its fault
would sound like the fix had failed.
"""

from __future__ import annotations

import base64
import json

from valryn_h3.manifest import load_manifest

# Runs on the image's own Python, which has nothing of Valryn's yet.
_SCRIPT = """
import base64, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
for patch in json.loads(base64.b64decode(sys.argv[2])):
    file = root / patch["file"]
    text = file.read_bytes().decode("utf-8")
    end = "\\r\\n" if "\\r\\n" in text else "\\n"
    find, replace = (patch[key].replace("\\n", end) for key in ("find", "replace"))
    if text.count(find) != 1:
        sys.exit(f"The patch to {file} matched {text.count(find)} times, not once.")
    file.write_bytes(text.replace(find, replace).encode("utf-8"))
"""


def patch_command(entry_id: str, node_dir: str) -> str:
    """The shell command that applies a manifest entry's patches to `node_dir`."""
    entry = next(entry for entry in load_manifest()["host_models"] if entry["id"] == entry_id)
    patches = [{key: patch[key] for key in ("file", "find", "replace")} for patch in entry["patches"]]
    script, payload = (base64.b64encode(text.encode()).decode() for text in (_SCRIPT, json.dumps(patches)))
    return f"python -c \"import base64;exec(base64.b64decode('{script}'))\" {node_dir} {payload}"
