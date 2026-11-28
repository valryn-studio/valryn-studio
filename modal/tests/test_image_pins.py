"""The Modal image runs each custom node the bundled Local ComfyUI runs at the
same commit and with the same packages, read from `config/models.json`, so a
graph that loads on one loads on the other."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from valryn_h3 import config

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
