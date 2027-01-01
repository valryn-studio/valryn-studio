"""The Modal image runs each custom node the bundled Local ComfyUI runs at the
same commit and with the same packages, read from `config/models.json`, so a
graph that loads on one loads on the other."""

import json
import shlex
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from valryn_h3 import config, node_patches

MANIFEST = Path(__file__).resolve().parents[2] / "config" / "models.json"


def bundled(repo: str) -> dict:
    entries = json.loads(MANIFEST.read_text(encoding="utf-8"))["host_models"]
    return next(entry for entry in entries if entry.get("kind") == "node" and entry["repo"] == repo)


def packages(steps: list[list[str]], no_deps: bool) -> set[str]:
    return {arg for step in steps if ("--no-deps" in step) == no_deps for arg in step[1:] if not arg.startswith("-")}


class ImagePinTests(unittest.TestCase):
    def test_each_shared_node_is_at_the_bundled_commit(self):
        for repo, commit in (
            (config.FOLEY_NODE_REPO, config.FOLEY_NODE_COMMIT),
            (config.QWEN_TTS_NODE_REPO, config.QWEN_TTS_NODE_COMMIT),
            (config.BREEZE_TTS_NODE_REPO, config.BREEZE_TTS_NODE_COMMIT),
        ):
            name = repo.removeprefix("https://github.com/")
            self.assertEqual(bundled(name)["revision"], commit, name)

    def test_foley_loads_with_the_bundled_packages(self):
        """Foley imports timm, omegaconf and loguru on load; an image without
        timm loaded no Foley node at all, and ComfyUI refused every graph."""
        steps = bundled("phazei/ComfyUI-HunyuanVideo-Foley")["pip"]
        self.assertEqual(packages(steps, no_deps=True), {config.FOLEY_DIFFUSERS, config.FOLEY_TIMM})
        self.assertEqual(packages(steps, no_deps=False), set(config.FOLEY_PACKAGES.split()))

    def test_speech_nodes_share_their_pins(self):
        breeze = bundled("saganaki22/ComfyUI-Breeze-TTS-2")["pip"]
        self.assertEqual(packages(breeze, no_deps=False), set(config.BREEZE_TTS_PACKAGES.split()))
        qwen = bundled("flybirdxx/ComfyUI-Qwen-TTS")["pip"]
        self.assertEqual(packages(qwen, no_deps=True), {config.QWEN_TTS_PACKAGE})
        self.assertIn(config.QWEN_TTS_TRANSFORMERS, packages(qwen, no_deps=False))


class NodePatchTests(unittest.TestCase):
    """The build command is run here for real, on a file holding what the patches look for."""

    def setUp(self):
        self.entry = bundled("flybirdxx/ComfyUI-Qwen-TTS")
        self.patches = self.entry["patches"]
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def build(self, text: str) -> tuple[int, str]:
        file = self.root / self.patches[0]["file"]
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(text.encode())
        command = node_patches.patch_command(config.QWEN_TTS_NODE_ENTRY, self.root.as_posix())
        done = subprocess.run([sys.executable, *shlex.split(command)[1:]], capture_output=True, text=True)
        return done.returncode, file.read_bytes().decode()

    def test_the_image_patches_qwen_tts_as_local_does(self):
        self.assertEqual(config.QWEN_TTS_NODE_ENTRY, self.entry["id"])
        self.assertEqual({patch["file"] for patch in self.patches}, {self.patches[0]["file"]})
        for end in ("\n", "\r\n"):
            code, text = self.build("\n# between\n".join(p["find"] for p in self.patches).replace("\n", end))
            self.assertEqual(code, 0)
            self.assertEqual(text, "\n# between\n".join(p["replace"] for p in self.patches).replace("\n", end))

    def test_a_patch_that_does_not_match_once_stops_the_build(self):
        whole = "\n".join(p["find"] for p in self.patches)
        for text in ("def other(self):\n", whole + "\n" + whole):
            self.assertNotEqual(self.build(text)[0], 0)

    def test_the_gpu_image_runs_the_patch(self):
        """A source assertion: the image's steps are only observable on Modal."""
        app = (Path(__file__).resolve().parents[1] / "modal_app.py").read_text(encoding="utf-8")
        self.assertIn("node_patches.patch_command(QWEN_TTS_NODE_ENTRY, QWEN_TTS_NODE_DIR)", app)


class OneVolumeTests(unittest.TestCase):
    def test_everything_valryn_keeps_on_modal_is_on_one_volume(self):
        """Weights, the boot record, the Hugging Face cache and job outputs all
        live on the valryn-studio Volume. A source assertion: which Volumes a
        deployment mounts is only observable on Modal itself."""
        app = (Path(__file__).resolve().parents[1] / "modal_app.py").read_text(encoding="utf-8")
        self.assertEqual(app.count("modal.Volume.from_name("), 1)
        self.assertIn("modal.Volume.from_name(MODAL_VOLUME_NAME,", app)
        self.assertEqual(config.MODAL_VOLUME_NAME, "valryn-studio")
        self.assertTrue(config.HF_CACHE_ROOT.startswith("/models/"))
        self.assertIn('JOB_OUTPUT_ROOT = "/models/.valryn/jobs"', app)


if __name__ == "__main__":
    unittest.main()
