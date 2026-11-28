import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from valryn_h3 import hf
from valryn_h3.manifest import (
    file_specs,
    load_manifest,
    image_nodes,
    modal_packs,
    models_for_packs,
    resolve_packs,
    snapshot_specs,
)


def _fake_snapshot(files: dict[str, bytes]):
    def download(repo_id, revision, local_dir, allow_patterns=None, ignore_patterns=None):
        for name, data in files.items():
            path = Path(local_dir) / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        return local_dir
    return download


class SnapshotStagingTests(unittest.TestCase):
    """Folders a custom node loads whole must land complete, keyed by one file."""

    def test_stages_a_whole_folder_and_skips_it_once_present(self):
        big = b"x" * (2 * 1024 * 1024)
        spec = [("org/repo", None, None, "tts/org_repo", "model.pt", "rev")]
        with tempfile.TemporaryDirectory() as root, mock.patch.object(hf, "SCRATCH_ROOT", str(Path(root) / "scratch")):
            fake = _fake_snapshot({"config.json": b"{}", "audio_tokenizer/model.bin": b"t", "model.pt": big})
            with mock.patch("huggingface_hub.snapshot_download", side_effect=fake) as download:
                hf.download_snapshots(models_root=root, specs=spec)
                hf.download_snapshots(models_root=root, specs=spec)
            folder = Path(root) / "tts" / "org_repo"
            self.assertTrue((folder / "config.json").is_file())
            self.assertTrue((folder / "audio_tokenizer" / "model.bin").is_file())
            self.assertTrue(hf.snapshot_present("tts/org_repo", "model.pt", root))
            self.assertEqual(download.call_count, 1)

    def test_refuses_a_folder_whose_key_file_is_truncated(self):
        spec = [("org/repo", None, None, "vocoder", "model.pt", "rev")]
        with tempfile.TemporaryDirectory() as root, mock.patch.object(hf, "SCRATCH_ROOT", str(Path(root) / "scratch")):
            with mock.patch("huggingface_hub.snapshot_download", side_effect=_fake_snapshot({"model.pt": b"short"})):
                with self.assertRaisesRegex(RuntimeError, "failed validation"):
                    hf.download_snapshots(models_root=root, specs=spec)

    def test_a_folder_model_is_part_of_model_verification(self):
        with tempfile.TemporaryDirectory() as root:
            missing = hf.verify_models(models_root=root)
        self.assertTrue(any("qwen-tts" in path and path.endswith("model.safetensors") for path in missing))

    def test_the_allow_list_reaches_the_hub_call(self):
        """A folder's repo can carry far more than its node reads (training state, other precisions).

        The allow-list lives in the manifest, so what actually matters is that it
        is handed to snapshot_download rather than dropped on the way.
        """
        spec = [("org/repo", ["weights.pt", "config.json"], None, "vocoder", "weights.pt", "rev")]
        with tempfile.TemporaryDirectory() as root, mock.patch.object(hf, "SCRATCH_ROOT", str(Path(root) / "scratch")):
            fake = _fake_snapshot({"weights.pt": b"x" * (2 * 1024 * 1024), "config.json": b"{}"})
            with mock.patch("huggingface_hub.snapshot_download", side_effect=fake) as download:
                hf.download_snapshots(models_root=root, specs=spec)
            self.assertEqual(download.call_args.kwargs["allow_patterns"], ["weights.pt", "config.json"])


class PackSelectionTests(unittest.TestCase):
    """Modal stages what the user chose, read from the same manifest the app reads."""

    def setUp(self):
        self.manifest = load_manifest()

    def test_a_pack_brings_what_it_requires_and_every_required_pack(self):
        self.assertEqual(resolve_packs(["speech"], self.manifest), ["references", "speech"])
        # Nothing chosen still stages what the backend cannot render without.
        self.assertEqual(resolve_packs([], self.manifest), ["references"])
        # None means install all.
        self.assertEqual(len(resolve_packs(None, self.manifest)), len(self.manifest["packs"]))
        with self.assertRaisesRegex(ValueError, "No pack named"):
            resolve_packs(["nope"], self.manifest)

    def test_every_gpu_pack_stages_on_this_image(self):
        """Every pack but Local's own Drama 3 build runs on Modal: each custom
        node a pack names is pinned in config.py."""
        staged = [p for p in self.manifest["packs"] if p["id"] != "drama-local"]
        self.assertEqual(modal_packs(None, self.manifest), [p["id"] for p in staged])
        for pack in staged:
            for node in pack.get("nodes", []):
                self.assertIn(node.lower(), image_nodes(), f"{pack['id']} needs {node}")

    def test_the_volume_never_stages_a_pack_whose_nodes_the_image_lacks(self):
        """Staging weights no graph on the image can load buys gigabytes of
        Volume that nothing reads, so such a pack is left out, and naming it
        is refused."""
        without_breeze = image_nodes() - {"saganaki22/comfyui-breeze-tts-2"}
        self.assertNotIn("breeze", modal_packs(None, self.manifest, without_breeze))
        self.assertIn("music", modal_packs(None, self.manifest, without_breeze))
        with self.assertRaisesRegex(ValueError, "lacks the custom nodes the breeze pack"):
            modal_packs(["breeze"], self.manifest, without_breeze)

    def test_the_minimum_is_h3_references_with_frames_and_turbo_apart(self):
        minimum = models_for_packs([], self.manifest)
        self.assertEqual(sorted(m["id"] for m in minimum), ["h3-audio-vae", "h3-ref2v-turbo", "h3-ref2va", "h3-text-encoder", "h3-video-vae"])
        self.assertTrue(all(m["pack"] == "references" for m in minimum))
        self.assertIn("video", modal_packs(["video"], self.manifest))
        self.assertIn("turbo", modal_packs(["turbo"], self.manifest))

    def test_the_manifest_pins_every_revision(self):
        """A manifest resolving `main` would stage whatever is there that day,
        which is how the Volume and a local install came to differ."""
        for model in self.manifest["models"]:
            self.assertNotEqual(model["revision"], "main", model["id"])
            self.assertGreaterEqual(len(model["revision"]), 12, model["id"])

    def test_every_entry_becomes_exactly_one_spec(self):
        entries = models_for_packs(None, self.manifest)
        self.assertEqual(len(file_specs(entries)) + len(snapshot_specs(entries)), len(entries))
        # The revision in each spec is the entry's own, not a default.
        for repo, _path, _dir, _name, revision in file_specs(entries):
            self.assertTrue(revision and revision != "main", repo)

    def test_a_manifest_missing_a_revision_is_refused(self):
        broken = {
            "format": 2,
            "packs": [{"id": "video", "name": "V", "requires": [], "required": True, "unlocks": "x"}],
            "models": [{
                "id": "m", "pack": "video", "kind": "file", "directory": "d",
                "repo": "r", "revision": "", "filename": "f", "repo_path": "p",
                "size_bytes": 1, "sha256": "a" * 64,
            }],
        }
        import json
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "models.json"
            path.write_text(json.dumps(broken), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "revision"):
                load_manifest(path)


if __name__ == "__main__":
    unittest.main()
