import io
import json
import sys
import tempfile
import types
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from valryn_h3 import durable_job
from valryn_h3.durable_job import cancel_prompt, persist_outputs, rewrite_staged_names, stage_inputs, validate_graph, validate_job_id
from modal_app import _claim_and_spawn_job, _decode_job_request, _job_state, _release_job


class Store:
    def __init__(self):
        self.values = {}

    def get(self, key):
        return self.values.get(key)

    def put(self, key, value, skip_if_exists=False):
        if skip_if_exists and key in self.values:
            return False
        self.values[key] = value
        return True

    def pop(self, key, default=None):
        return self.values.pop(key, default)


class DurableJobBoundaryTests(unittest.TestCase):
    def test_job_state_keeps_the_final_record_written_while_it_was_read(self):
        store = Store()
        job_id = "00000000-0000-4000-8000-000000000001"
        running = {"status": "running", "call_id": "fc-1", "attempt": 1,
                   "gpu_attempts": [{"attempt": 1, "gpu_seconds": 160.0, "complete": False}]}
        final = {**running, "status": "completed", "result": {"status": "completed"},
                 "gpu_attempts": [{"attempt": 1, "gpu_seconds": 170.0, "complete": True}]}
        store.put(job_id, running)

        def call_returns(call_id):
            # The worker writes its final record, then its call returns.
            store.put(job_id, final)
            return {"status": "completed"}

        self.assertEqual(_job_state(job_id, store, call_returns)["gpu_attempts"], final["gpu_attempts"])
        self.assertEqual(store.get(job_id)["gpu_attempts"], final["gpu_attempts"])

    def test_attempt_timing_preserves_preemption_and_freezes_completed_duration(self):
        now = [10.0]
        first = durable_job.GpuAttemptTiming([], 1, lambda: now[0])
        now[0] = 20.0
        unfinished = first.snapshot()
        self.assertEqual(unfinished, [{"attempt": 1, "gpu_seconds": 10, "complete": False}])
        resumed = durable_job.GpuAttemptTiming(unfinished, 2, lambda: now[0])
        now[0] = 50.0
        resumed.finish()
        now[0] = 90.0
        self.assertEqual(resumed.snapshot(), unfinished + [{"attempt": 2, "gpu_seconds": 30, "complete": True}])

    def test_attempt_records_the_gpu_it_ran_on(self):
        now = [0.0]
        timing = durable_job.GpuAttemptTiming([], 1, lambda: now[0], gpu="NVIDIA B200")
        now[0] = 12.0
        timing.finish()
        self.assertEqual(timing.snapshot(), [{"attempt": 1, "gpu_seconds": 12, "complete": True, "gpu": "NVIDIA B200"}])

    def test_rejects_unstaged_file_references(self):
        graph = {"1": {"class_type": "LoadImage", "inputs": {"image": "outside.png"}}}
        with self.assertRaisesRegex(ValueError, "unstaged"):
            validate_graph(graph, set())

    def test_stages_and_rewrites_owned_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            names, paths = stage_inputs({"reference.png": b"image bytes"}, directory)
            graph = {"1": {"class_type": "LoadImage", "inputs": {"image": "reference.png"}}}
            rewrite_staged_names(graph, names)
            validate_graph(graph, set(names.values()))
            self.assertTrue(paths[0].is_file())
            self.assertEqual(Path(graph["1"]["inputs"]["image"]).name, names["reference.png"])

    def test_stages_and_rewrites_owned_audio_inputs(self):
        with tempfile.TemporaryDirectory() as directory:
            names, paths = stage_inputs({"reference.wav": b"audio bytes"}, directory)
            graph = {"1": {"class_type": "LoadAudio", "inputs": {"audio": "reference.wav"}}}
            rewrite_staged_names(graph, names)
            validate_graph(graph, set(names.values()))
            self.assertTrue(paths[0].is_file())
            self.assertEqual(Path(graph["1"]["inputs"]["audio"]).name, names["reference.wav"])

    def test_rejects_unbounded_graphs(self):
        graph = {str(index): {"class_type": "Node", "inputs": {}} for index in range(513)}
        with self.assertRaisesRegex(ValueError, "512"):
            validate_graph(graph, set())

    def test_a_bad_graph_is_refused_before_a_gpu_is_started(self):
        job_id = "3d594650-3436-4cdd-9264-e095a7637f6b"
        load = lambda name: {"1": {"class_type": "LoadImage", "inputs": {"image": name}}}
        for graph in ({}, {"1": {"class_type": "LoadImageMask", "inputs": {"image": "a.png"}}}, load("other.png")):
            with self.subTest(graph=graph), self.assertRaises(ValueError):
                _decode_job_request({"job_id": job_id, "graph": graph, "inputs": {"a.png": "YQ=="}})
        self.assertEqual(_decode_job_request({"job_id": job_id, "graph": load("a.png"), "inputs": {"a.png": "YQ=="}})[2], {"a.png": b"a"})

    def test_decoding_a_request_drops_each_files_text(self):
        payload = {"job_id": "3d594650-3436-4cdd-9264-e095a7637f6b", "inputs": {"a.png": "YQ=="},
                   "graph": {"1": {"class_type": "LoadImage", "inputs": {"image": "a.png"}}}}
        self.assertEqual(_decode_job_request(payload)[2], {"a.png": b"a"})
        self.assertEqual(payload["inputs"], {})

    def test_job_ids_must_be_canonical_uuids(self):
        valid = "3d594650-3436-4cdd-9264-e095a7637f6b"
        self.assertEqual(validate_job_id(valid), valid)
        for unsafe in ("..", "not-a-job", "3d59465034364cdd9264e095a7637f6b"):
            with self.subTest(unsafe=unsafe), self.assertRaisesRegex(ValueError, "UUID"):
                validate_job_id(unsafe)

    def test_failed_modal_start_releases_job_claim(self):
        store = Store()
        job_id = "3d594650-3436-4cdd-9264-e095a7637f6b"

        def fail_start(*_args):
            raise OSError("spawn failed")

        with self.assertRaisesRegex(OSError, "spawn failed"):
            _claim_and_spawn_job(job_id, {}, {}, store, fail_start)
        self.assertIsNone(store.get(job_id))


    def test_release_removes_outputs_and_refuses_resubmission(self):
        store = Store()
        job_id = "3d594650-3436-4cdd-9264-e095a7637f6b"
        store.put(job_id, {"status": "completed", "call_id": "fc-1", "attempt": 1})
        commits = []
        with tempfile.TemporaryDirectory() as root:
            output = Path(root) / job_id
            output.mkdir()
            (output / "000-take.mp4").write_bytes(b"video")
            _release_job(job_id, store, root, lambda: commits.append(True))
            self.assertFalse(output.exists())
        self.assertEqual(commits, [True])
        self.assertEqual(store.get(job_id)["status"], "released")
        self.assertEqual(store.get(job_id)["call_id"], "fc-1")

        def start(*_args):
            raise AssertionError("a released job must never start another render")

        with self.assertRaisesRegex(RuntimeError, "released"):
            _claim_and_spawn_job(job_id, {}, {}, store, start)

    def test_release_refuses_an_active_job(self):
        store = Store()
        job_id = "3d594650-3436-4cdd-9264-e095a7637f6b"
        store.put(job_id, {"status": "running", "call_id": "fc-1"})
        with tempfile.TemporaryDirectory() as root:
            output = Path(root) / job_id
            output.mkdir()
            with self.assertRaisesRegex(RuntimeError, "active"):
                _release_job(job_id, store, root, lambda: None)
            self.assertTrue(output.exists())
        self.assertEqual(store.get(job_id)["status"], "running")


    def test_cancel_interrupts_a_running_prompt_despite_empty_comfy_bodies(self):
        calls = []

        class Response:
            def __init__(self, body):
                self.body = body

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self):
                return self.body

        def urlopen(request, timeout=None):
            calls.append((request.get_method(), request.full_url))
            if request.get_method() == "GET":
                return Response(b'{"queue_running": [[0, "p-1"]], "queue_pending": []}')
            return Response(b"")

        original = durable_job.urllib.request.urlopen
        durable_job.urllib.request.urlopen = urlopen
        try:
            cancel_prompt("p-1", 8188)
        finally:
            durable_job.urllib.request.urlopen = original
        self.assertIn(("POST", "http://127.0.0.1:8188/interrupt"), calls)

    def test_a_refused_graph_fails_with_comfyuis_reason(self):
        """ComfyUI refuses a graph it cannot run with a 400 whose body says
        why. That reason is the job's error, not urllib's bare HTTP 400."""
        cases = {
            "a node that failed to load": (
                {"error": {"type": "missing_node_type", "message": "Node 'HunyuanModelLoader' not found. The custom node may not be installed.", "details": "Node ID '#10'"}, "node_errors": {}},
                "ComfyUI rejected the graph: Node 'HunyuanModelLoader' not found. The custom node may not be installed. (Node ID '#10')",
            ),
            "a value not in a list": (
                {
                    "error": {"type": "prompt_outputs_failed_validation", "message": "Prompt outputs failed validation", "details": ""},
                    "node_errors": {"10": {"class_type": "HunyuanModelLoader", "errors": [
                        {"type": "value_not_in_list", "message": "Value not in list", "details": "model_name: 'x.safetensors' not in []"},
                    ]}},
                },
                "ComfyUI rejected the graph: Prompt outputs failed validation; HunyuanModelLoader (node 10): Value not in list (model_name: 'x.safetensors' not in [])",
            ),
        }
        socket = mock.Mock()
        websocket = types.SimpleNamespace(create_connection=lambda *_args, **_kwargs: socket, WebSocketTimeoutException=TimeoutError)
        for name, (body, expected) in cases.items():
            with self.subTest(name):
                def urlopen(request, timeout=None, body=body):
                    raise urllib.error.HTTPError(request.full_url, 400, "Bad Request", {}, io.BytesIO(json.dumps(body).encode()))

                with mock.patch.dict(sys.modules, {"websocket": websocket}), mock.patch.object(durable_job.urllib.request, "urlopen", urlopen):
                    with self.assertRaises(RuntimeError) as raised:
                        durable_job.submit_and_watch({"10": {"class_type": "HunyuanModelLoader", "inputs": {}}}, 8188)
                self.assertEqual(str(raised.exception), expected)

    def test_persist_outputs_drops_load_video_previews_and_keeps_the_saved_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            comfy = Path(tmp) / "output"
            comfy.mkdir()
            (comfy / "Valryn_SFX_00001_.flac").write_bytes(b"audio")
            job = "123e4567-e89b-12d3-a456-426614174000"
            outputs = {
                "20": {"images": [{"filename": "take.mp4", "subfolder": "", "type": "input"}], "animated": [True]},
                "40": {"audio": [{"filename": "Valryn_SFX_00001_.flac", "subfolder": "", "type": "output"}]},
            }
            persisted, sources = persist_outputs(outputs, str(comfy), Path(tmp) / "jobs" / job, job)
            self.assertEqual(sources, [comfy / "Valryn_SFX_00001_.flac"])
            self.assertEqual(persisted["20"]["images"], [])
            self.assertEqual(persisted["40"]["audio"][0]["filename"], "000-Valryn_SFX_00001_.flac")

    def test_persist_outputs_refuses_a_file_outside_the_output_folder(self):
        with tempfile.TemporaryDirectory() as tmp:
            comfy = Path(tmp) / "output"
            comfy.mkdir()
            secret = Path(tmp) / "secret.txt"
            secret.write_bytes(b"keep me")
            job = "123e4567-e89b-12d3-a456-426614174000"
            for item in ({"filename": "secret.txt", "subfolder": "..", "type": "output"},
                         {"filename": str(secret), "subfolder": "", "type": "output"}):
                with self.assertRaisesRegex(ValueError, "leaves the output folder"):
                    persist_outputs({"9": {"images": [item]}}, str(comfy), Path(tmp) / "jobs" / job, job)
            self.assertEqual(secret.read_bytes(), b"keep me")

    def test_refuses_core_loaders_that_read_files_it_did_not_stage(self):
        for class_type in ("LoadImageMask", "LoadImageOutput"):
            with self.assertRaisesRegex(ValueError, "did not stage"):
                validate_graph({"1": {"class_type": class_type, "inputs": {"image": "../../secret.png"}}}, set())

    def test_persist_outputs_copies_subfolder_outputs_and_names_their_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            comfy = Path(tmp) / "output"
            (comfy / "valryn").mkdir(parents=True)
            (comfy / "valryn" / "Valryn_H3_Base_00001_.mp4").write_bytes(b"video")
            (comfy / "Valryn_QwenImage_00001_.png").write_bytes(b"image")
            (comfy / "valryn" / "Valryn_Speech_00001_.wav").write_bytes(b"audio")
            job = "123e4567-e89b-12d3-a456-426614174000"
            outputs = {
                "70": {"videos": [{"filename": "Valryn_H3_Base_00001_.mp4", "subfolder": "valryn", "type": "output"}]},
                "71": {"images": [{"filename": "Valryn_QwenImage_00001_.png", "subfolder": "", "type": "output"}]},
                "72": {"audio": [{"filename": "Valryn_Speech_00001_.wav", "subfolder": "valryn", "type": "output"}]},
            }
            persisted, sources = persist_outputs(outputs, str(comfy), Path(tmp) / "jobs" / job, job)
            self.assertEqual(sources, [
                comfy / "valryn" / "Valryn_H3_Base_00001_.mp4",
                comfy / "Valryn_QwenImage_00001_.png",
                comfy / "valryn" / "Valryn_Speech_00001_.wav",
            ])
            self.assertEqual(persisted["70"]["videos"][0], {"filename": "000-Valryn_H3_Base_00001_.mp4", "subfolder": job, "type": "durable"})
            self.assertEqual(persisted["72"]["audio"][0], {"filename": "002-Valryn_Speech_00001_.wav", "subfolder": job, "type": "durable"})
            self.assertEqual((Path(tmp) / "jobs" / job / "001-Valryn_QwenImage_00001_.png").read_bytes(), b"image")
            self.assertEqual((Path(tmp) / "jobs" / job / "002-Valryn_Speech_00001_.wav").read_bytes(), b"audio")
            self.assertEqual(outputs["70"]["videos"][0]["subfolder"], "valryn")


if __name__ == "__main__":
    unittest.main()