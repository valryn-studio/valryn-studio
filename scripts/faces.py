# Valryn's face tools: measurement and pixels for face_check and face_fix.
#
# Run by the worker on Local's Python (the one beside ComfyUI, like
# auk-enhance.py) with one JSON job file: `python -I faces.py <command> <job.json>`.
# It needs only numpy, OpenCV and onnxruntime, and runs every model on the GPU
# when onnxruntime has one (the pack's GPU runtime, below), else on the CPU,
# from the Faces pack (config/models.json `faces`): InsightFace buffalo_l's
# RetinaFace detector (det_10g), ArcFace recognizer (w600k_r50) and 106-point
# landmarks (2d106det), inswapper_128 and CodeFormer.
#
# It measures and paints; it decides nothing. Which face is whom, which frames
# keep the swap (the never-worse gate) and the paste-back ellipse are computed
# in TypeScript (src/server/media/faces.ts) from what `measure` and `fix`
# report, and handed back to `composite` as numbers.
#
# Commands:
#   measure  every face in sampled frames of each video: box, detector score,
#            yaw, and ArcFace similarity to each named reference image.
#   fix      swap one target face (picked by likeness to its references, never
#            by position) in every frame of a work video (the take, or the take
#            upscaled 2x), at its five points smoothed over time; mix in
#            CodeFormer's restoration; paste only the face's area onto the
#            original frame; steady its colour and detail over time;
#            and measure original against swapped for the gate.
#   composite  original pixels everywhere except a feathered ellipse per frame,
#            weighted per frame, from the swapped video; the original's sound.
#   contact  a contact sheet of face crops with labels.
#
# Progress is printed as `progress <0..1>` lines.

import json
import mmap
import os
import subprocess
import sys

# The pack's GPU runtime (face-gpu-runtime): onnxruntime's CUDA build and NVIDIA's libraries in a folder
# of their own, put first on the path so this Python's own packages stay as they are. Valryn names it.
_GPU_LIB = os.environ.get('VALRYN_FACES_GPU_LIB')
if _GPU_LIB and os.path.isdir(_GPU_LIB):
    sys.path.insert(0, _GPU_LIB)

import cv2
import numpy as np
import onnxruntime as ort


def choose_providers():
    """The GPU when this Python's onnxruntime has one (onnxruntime-gpu: CUDA; onnxruntime-directml: DirectML), else the CPU.
    The same models give the same results on each, up to rounding; only the speed differs."""
    available = ort.get_available_providers()
    if 'CUDAExecutionProvider' in available:
        # onnxruntime-gpu[cuda,cudnn] brings NVIDIA's libraries as wheels; load them before the first session.
        if hasattr(ort, 'preload_dlls'):
            try: ort.preload_dlls()
            except Exception: pass
        return ['CUDAExecutionProvider', 'CPUExecutionProvider']
    if 'DmlExecutionProvider' in available:
        return ['DmlExecutionProvider', 'CPUExecutionProvider']
    return ['CPUExecutionProvider']


PROVIDERS = choose_providers()
# ArcFace's five-point template at 112 px.
ARCFACE_112 = np.array([[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]], np.float32)
# inswapper's 128 px crop: InsightFace's estimate_norm for 128 shifts the 112 template 8 px right.
INSWAPPER_128 = ARCFACE_112 + np.array([8.0, 0.0], np.float32)
# CodeFormer's FFHQ template at 512 px (facexlib).
FFHQ_512 = np.array([[192.98138, 239.94708], [318.90277, 240.1936], [256.63416, 314.01935], [201.26117, 371.41043], [313.08905, 371.15118]], np.float32)
# Faces smaller than this (box height, px) are not measured: no detector or recognizer reads them.
MIN_FACE_PX = 12
# Bystanders smaller than this are not compared: their embeddings are noise.
MIN_BYSTANDER_PX = 24
# Expression is compared only on faces at least this tall.
MIN_EXPRESSION_PX = 32
# The least likeness to its references at which a face is taken for the target without a track to follow.
IDENTIFY_MIN = 0.15
# How much a face must overlap the target's last box to be taken for it on its track alone.
TRACK_IOU = 0.5


def say_progress(value):
    print(f'progress {max(0.0, min(1.0, value)):.4f}', flush=True)


class Models:
    def __init__(self, folder):
        self.folder = folder
        self._det = self._rec = self._lmk = self._swap = self._emap = self._restore = None

    def _session(self, name):
        path = os.path.join(self.folder, name)
        if not os.path.exists(path):
            raise SystemExit(f'Missing {name} in {self.folder}: install the Faces pack.')
        options = ort.SessionOptions()
        options.log_severity_level = 3
        session = ort.InferenceSession(path, options, providers=PROVIDERS)
        # Which device it really runs on: a GPU provider whose libraries fail to load falls back to the CPU.
        print(f'device {name} {session.get_providers()[0]}', file=sys.stderr, flush=True)
        return session

    @property
    def det(self):
        if self._det is None: self._det = self._session('det_10g.onnx')
        return self._det

    @property
    def rec(self):
        if self._rec is None: self._rec = self._session('w600k_r50.onnx')
        return self._rec

    @property
    def lmk(self):
        if self._lmk is None: self._lmk = self._session('2d106det.onnx')
        return self._lmk

    @property
    def swap(self):
        if self._swap is None:
            self._swap = self._session('inswapper_128.onnx')
            self._emap = last_initializer(os.path.join(self.folder, 'inswapper_128.onnx'))
        return self._swap

    @property
    def restore(self):
        if self._restore is None: self._restore = self._session('codeformer.onnx')
        return self._restore


# --- inswapper's embedding map: the model file's last initializer, read from its protobuf ---

def _varint(buf, pos):
    result = shift = 0
    while True:
        byte = buf[pos]; pos += 1
        result |= (byte & 0x7F) << shift
        if byte < 0x80: return result, pos
        shift += 7


def _fields(buf, start, end):
    pos = start
    while pos < end:
        key, pos = _varint(buf, pos)
        field, wire = key >> 3, key & 7
        if wire == 0:
            value, pos = _varint(buf, pos); yield field, wire, value, None
        elif wire == 1:
            yield field, wire, pos, pos + 8; pos += 8
        elif wire == 2:
            length, pos = _varint(buf, pos); yield field, wire, pos, pos + length; pos += length
        elif wire == 5:
            yield field, wire, pos, pos + 4; pos += 4
        else:
            raise ValueError(f'Unsupported protobuf wire type {wire}.')


def last_initializer(path):
    """The last initializer of an ONNX graph as a float32 matrix (InsightFace's INSwapper reads its emap so)."""
    with open(path, 'rb') as handle, mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as buf:
        graph = next(((s, e) for f, w, s, e in _fields(buf, 0, len(buf)) if f == 7 and w == 2), None)
        if graph is None: raise SystemExit('inswapper_128.onnx has no graph.')
        last = None
        for f, w, s, e in _fields(buf, graph[0], graph[1]):
            if f == 5 and w == 2: last = (s, e)
        dims, raw, floats = [], None, None
        for f, w, s, e in _fields(buf, last[0], last[1]):
            if f == 1 and w == 0: dims.append(s)
            elif f == 1 and w == 2:
                pos = s
                while pos < e:
                    value, pos = _varint(buf, pos); dims.append(value)
            elif f == 9 and w == 2: raw = bytes(buf[s:e])
            elif f == 4 and w == 2: floats = bytes(buf[s:e])
        data = np.frombuffer(raw if raw is not None else floats, dtype=np.float32).copy()
        return data.reshape(dims)


# --- detection, recognition, landmarks ---

def iou(a, b):
    x1, y1, x2, y2 = max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    return inter / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter + 1e-9)


def _detect(models, img, size):
    h, w = img.shape[:2]
    scale = size / max(h, w)
    nh, nw = int(round(h * scale)), int(round(w * scale))
    canvas = np.zeros((size, size, 3), np.uint8)
    canvas[:nh, :nw] = cv2.resize(img, (nw, nh))
    blob = cv2.dnn.blobFromImage(canvas, 1 / 128, (size, size), (127.5, 127.5, 127.5), swapRB=True)
    outs = models.det.run(None, {models.det.get_inputs()[0].name: blob})
    found = []
    for i, stride in enumerate((8, 16, 32)):
        scores, boxes, points = outs[i].reshape(-1), outs[i + 3].reshape(-1, 4), outs[i + 6].reshape(-1, 10)
        side = size // stride
        cy, cx = np.mgrid[:side, :side]
        centers = np.repeat((np.stack([cx, cy], -1).reshape(-1, 2) * stride).astype(np.float32), 2, axis=0)
        for j in np.where(scores >= 0.5)[0]:
            c = centers[j]; d = boxes[j] * stride
            box = np.array([c[0] - d[0], c[1] - d[1], c[0] + d[2], c[1] + d[3]]) / scale
            found.append((float(scores[j]), box, ((c + points[j].reshape(5, 2) * stride) / scale).astype(np.float32)))
    return found


def faces(models, img):
    """Every face, detected at two scales so small ones are found too, overlaps merged."""
    kept = []
    for face in sorted(_detect(models, img, 640) + _detect(models, img, 1280), key=lambda f: -f[0]):
        if face[1][3] - face[1][1] < MIN_FACE_PX: continue
        if all(iou(face[1], other[1]) < 0.4 for other in kept): kept.append(face)
    return kept


def embed(models, img, kps):
    matrix, _ = cv2.estimateAffinePartial2D(kps.astype(np.float32), ARCFACE_112, method=cv2.LMEDS)
    crop = cv2.warpAffine(img, matrix, (112, 112), borderValue=0)
    blob = cv2.dnn.blobFromImage(crop, 1 / 127.5, (112, 112), (127.5, 127.5, 127.5), swapRB=True)
    vector = models.rec.run(None, {models.rec.get_inputs()[0].name: blob})[0][0]
    return vector / np.linalg.norm(vector)


def yaw(kps):
    """Signed head turn from the five points: the nose's offset from the eyes' midpoint, in eye distances."""
    left, right, nose = kps[0], kps[1], kps[2]
    return float((nose[0] - (left[0] + right[0]) / 2) / (np.linalg.norm(right - left) + 1e-6))


def landmarks(models, img, box):
    w, h = box[2] - box[0], box[3] - box[1]
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    scale = 192 / (max(w, h) * 1.5)
    matrix = np.array([[scale, 0, 96 - cx * scale], [0, scale, 96 - cy * scale]], np.float32)
    crop = cv2.warpAffine(img, matrix, (192, 192))
    blob = cv2.dnn.blobFromImage(crop, 1.0, (192, 192), (0, 0, 0), swapRB=True)
    points = (models.lmk.run(None, {models.lmk.get_inputs()[0].name: blob})[0].reshape(-1, 2) + 1) * 96
    inverse = cv2.invertAffineTransform(matrix)
    return points @ inverse[:, :2].T + inverse[:, 2]


def expression_change(models, img_a, box_a, img_b, box_b):
    """Mouth change between two faces: all 106 landmarks Procrustes-aligned, then the mouth's (52-71) mean residual, x10."""
    a = landmarks(models, img_a, box_a); b = landmarks(models, img_b, box_b)
    a = a - a.mean(0); b = b - b.mean(0)
    a /= np.linalg.norm(a); b /= np.linalg.norm(b)
    u, _, vt = np.linalg.svd(b.T @ a)
    b = b @ (u @ vt)
    mouth = list(range(52, 72))
    return float(np.linalg.norm(a[mouth] - b[mouth], axis=1).mean() * 10)


def read_image(path):
    img = cv2.imdecode(np.fromfile(path, np.uint8), cv2.IMREAD_COLOR)
    if img is None: raise SystemExit(f'Cannot read {path}.')
    return img


def reference(models, path):
    """The embedding of the largest face in an image, with that face's five points."""
    img = read_image(path)
    found = faces(models, img)
    if not found:
        # A tight face crop fills the frame, which the detector misses: give it a border.
        pad = max(img.shape[:2]) // 2
        img = cv2.copyMakeBorder(img, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=(0, 0, 0))
        found = faces(models, img)
    if not found: raise SystemExit(f'No face found in {path}.')
    face = max(found, key=lambda f: f[1][2] - f[1][0])
    return embed(models, img, face[2]), img, face


# --- video in and out ---

def _read_exact(stream, size):
    buf = bytearray()
    while len(buf) < size:
        chunk = stream.read(size - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def frames(path, ffmpeg=None):
    """Yield every video frame in order. Uses FFmpeg when given so H.264 B-frame/edit-list clips never lose trailing frames."""
    if ffmpeg:
        info = video_info(path)
        width, height = info['width'], info['height']
        if width > 0 and height > 0:
            proc = subprocess.Popen(
                [ffmpeg, '-nostdin', '-v', 'error', '-i', path, '-vsync', '0', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-'],
                stdout=subprocess.PIPE,
            )
            frame_bytes = width * height * 3
            try:
                while True:
                    raw = _read_exact(proc.stdout, frame_bytes)
                    if raw is None:
                        return
                    yield np.frombuffer(raw, np.uint8).reshape((height, width, 3)).copy()
            finally:
                proc.stdout.close()
                proc.wait()
    capture = cv2.VideoCapture(path)
    if not capture.isOpened(): raise SystemExit(f'Cannot open {path}.')
    try:
        while True:
            ok, frame = capture.read()
            if not ok: return
            yield frame
    finally:
        capture.release()


def video_info(path):
    capture = cv2.VideoCapture(path)
    info = {'fps': capture.get(cv2.CAP_PROP_FPS) or 24.0, 'width': int(capture.get(3)), 'height': int(capture.get(4)), 'frames': int(capture.get(cv2.CAP_PROP_FRAME_COUNT))}
    capture.release()
    return info


def writer(ffmpeg, width, height, fps, out_args, audio_from=None):
    args = [ffmpeg, '-nostdin', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{width}x{height}', '-r', str(fps), '-i', '-']
    # No -shortest: with the sound copied it cuts the video to the audio's last packet, a frame short.
    if audio_from: args += ['-i', audio_from, '-map', '0:v', '-map', '1:a?', '-c:a', 'copy']
    return subprocess.Popen(args + out_args, stdin=subprocess.PIPE)


def close(process):
    process.stdin.close()
    if process.wait() != 0: raise SystemExit('FFmpeg could not write the video.')


# --- measure ---

def command_measure(job):
    models = Models(job['models'])
    refs = {key: reference(models, path)[0] for key, path in job['refs'].items()}
    stride = max(1, int(job.get('stride', 1)))
    videos = job['videos']
    totals = [max(1, video_info(v['path'])['frames']) for v in videos]
    done, everything = 0, sum(totals)
    for video, total in zip(videos, totals):
        info = video_info(video['path'])
        samples = []
        count = 0
        for index, frame in enumerate(frames(video['path'], job.get('ffmpeg'))):
            count = index + 1
            if index % stride == 0:
                found = []
                for score, box, kps in faces(models, frame):
                    e = embed(models, frame, kps)
                    found.append({'box': [round(float(x), 1) for x in box], 'score': round(score, 3), 'yaw': round(yaw(kps), 3),
                                  'sims': {key: round(float(np.dot(e, ref)), 4) for key, ref in refs.items()}})
                samples.append({'i': index, 'faces': found})
            done += 1
            if done % 12 == 0: say_progress(done / everything)
        info['frames'] = count or info['frames']
        with open(video['out'], 'w', encoding='utf-8') as handle:
            json.dump({**info, 'stride': stride, 'samples': samples}, handle)
    say_progress(1)


# --- fix ---

def _region(img, inverse, size):
    """The part of the frame a size x size crop lands on through `inverse`, a few pixels wider, and the matrix into it."""
    h, w = img.shape[:2]
    corners = np.array([[0, 0, 1], [size, 0, 1], [0, size, 1], [size, size, 1]], np.float32) @ inverse.T
    x0, y0 = int(max(0, np.floor(corners[:, 0].min()) - 4)), int(max(0, np.floor(corners[:, 1].min()) - 4))
    x1, y1 = int(min(w, np.ceil(corners[:, 0].max()) + 4)), int(min(h, np.ceil(corners[:, 1].max()) + 4))
    local = inverse.copy(); local[0, 2] -= x0; local[1, 2] -= y0
    return (x0, y0, x1, y1), local


def swap_face(models, img, kps, latent):
    """inswapper_128 on one face, pasted back with InsightFace's own eroded, blurred mask."""
    matrix, _ = cv2.estimateAffinePartial2D(kps.astype(np.float32), INSWAPPER_128, method=cv2.LMEDS)
    crop = cv2.warpAffine(img, matrix, (128, 128), borderValue=0.0)
    blob = cv2.dnn.blobFromImage(crop, 1.0 / 255, (128, 128), (0, 0, 0), swapRB=True)
    out = models.swap.run(None, {'target': blob, 'source': latent})[0]
    fake = np.clip(255 * out.transpose(0, 2, 3, 1)[0], 0, 255).astype(np.uint8)[:, :, ::-1]
    (x0, y0, x1, y1), local = _region(img, cv2.invertAffineTransform(matrix), 128)
    if x1 <= x0 or y1 <= y0: return img
    size = (x1 - x0, y1 - y0)
    fake = cv2.warpAffine(fake, local, size, borderValue=0.0)
    mask = cv2.warpAffine(np.full((128, 128), 255, np.float32), local, size, borderValue=0.0)
    mask[mask > 20] = 255
    rows, cols = np.where(mask == 255)
    if not len(rows): return img
    extent = int(np.sqrt((rows.max() - rows.min()) * (cols.max() - cols.min())))
    k = max(extent // 10, 10)
    mask = cv2.erode(mask, np.ones((k, k), np.uint8), iterations=1)
    k = max(extent // 20, 5)
    mask = cv2.GaussianBlur(mask, (2 * k + 1, 2 * k + 1), 0)[..., None] / 255.0
    result = img.copy()
    area = result[y0:y1, x0:x1].astype(np.float32)
    result[y0:y1, x0:x1] = (mask * fake + (1 - mask) * area).astype(np.uint8)
    return result


def restore_face(models, img, kps, weight):
    """CodeFormer on the face at those five points (the swapped face only), pasted back with a soft mask, fully visible."""
    matrix, _ = cv2.estimateAffinePartial2D(kps.astype(np.float32), FFHQ_512, method=cv2.LMEDS)
    crop = cv2.warpAffine(img, matrix, (512, 512), borderMode=cv2.BORDER_CONSTANT, borderValue=(135, 133, 132))
    blob = (cv2.cvtColor(crop, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0 - 0.5) / 0.5
    out = models.restore.run(None, {'input': blob.transpose(2, 0, 1)[None], 'weight': np.array(weight, dtype=np.float64)})[0][0]
    restored = cv2.cvtColor(((np.clip(out.transpose(1, 2, 0), -1, 1) + 1) / 2 * 255).round().astype(np.uint8), cv2.COLOR_RGB2BGR)
    (x0, y0, x1, y1), local = _region(img, cv2.invertAffineTransform(matrix), 512)
    if x1 <= x0 or y1 <= y0: return img
    size = (x1 - x0, y1 - y0)
    pasted = cv2.warpAffine(restored, local, size)
    mask = cv2.warpAffine(np.ones((512, 512), np.float32), local, size)
    edge = max(1, int(np.sqrt(mask.sum())) // 20)
    mask = cv2.erode(mask, np.ones((edge * 2, edge * 2), np.uint8))
    mask = cv2.GaussianBlur(mask, (edge * 2 + 1, edge * 2 + 1), 0)[..., None]
    result = img.copy()
    area = result[y0:y1, x0:x1].astype(np.float32)
    result[y0:y1, x0:x1] = (mask * pasted + (1 - mask) * area).astype(np.uint8)
    return result


def face_area(shape, kps):
    """Where the swap and its restoration paint, as a soft 0..1 mask over a frame of this shape: CodeFormer's 512 crop, eroded and feathered."""
    h, w = shape[:2]
    matrix, _ = cv2.estimateAffinePartial2D(kps.astype(np.float32), FFHQ_512, method=cv2.LMEDS)
    mask = cv2.warpAffine(np.ones((512, 512), np.float32), cv2.invertAffineTransform(matrix), (w, h))
    edge = max(1, int(np.sqrt(mask.sum())) // 20)
    mask = cv2.erode(mask, np.ones((edge * 2, edge * 2), np.uint8))
    return cv2.GaussianBlur(mask, (edge * 2 + 1, edge * 2 + 1), 0)


def runs(values):
    """The stretches of consecutive frames that have a value (not None), as (start, end)."""
    i, n = 0, len(values)
    while i < n:
        if values[i] is None: i += 1; continue
        j = i
        while j < n and values[j] is not None: j += 1
        yield i, j
        i = j


def steady_points(values, fps, min_cutoff, beta, max_drift=None):
    """Five points (or boxes) smoothed over each stretch the face is seen: a One Euro filter run forward and backward and
    averaged, so there is no lag, and fast moves are followed while small jitter is smoothed away. With max_drift, no
    smoothed coordinate strays more than that many pixels from the detected one, so a fast turn is never overshot."""
    dt = 1.0 / fps
    alpha = lambda cutoff: 1.0 / (1.0 + 1.0 / (2 * np.pi * cutoff * dt))
    def one_way(seq):
        out, dx = seq.copy(), np.zeros_like(seq[0])
        for k in range(1, len(seq)):
            dx = alpha(1.0) * (seq[k] - seq[k - 1]) / dt + (1 - alpha(1.0)) * dx
            a = alpha(min_cutoff + beta * np.abs(dx))
            out[k] = a * seq[k] + (1 - a) * out[k - 1]
        return out
    out = list(values)
    for i, j in runs(values):
        seq = np.stack(values[i:j]).astype(np.float32)
        both = 0.5 * (one_way(seq) + one_way(seq[::-1])[::-1])
        if max_drift is not None: both = np.clip(both, seq - max_drift, seq + max_drift)
        for k in range(j - i): out[i + k] = both[k]
    return out


def steady_series(values, radius):
    """Per-frame vectors averaged over each stretch with a Gaussian window of radius frames either side."""
    out = list(values)
    weights = np.exp(-0.5 * (np.arange(-radius, radius + 1) / max(1e-6, radius / 1.7)) ** 2)
    for i, j in runs(values):
        seq = np.stack(values[i:j]).astype(np.float32)
        for k in range(j - i):
            idx = np.clip(np.arange(k - radius, k + radius + 1), 0, j - i - 1)
            out[i + k] = (seq[idx] * weights[:, None]).sum(0) / weights.sum()
    return out


def _roi(shape, box, pad):
    h, w = shape[:2]
    s = max(box[2] - box[0], box[3] - box[1])
    return (int(max(0, box[0] - pad * s)), int(max(0, box[1] - pad * s)), int(min(w, box[2] + pad * s)), int(min(h, box[3] + pad * s)))


def lab_stats(img, box):
    """Mean and spread of L, a, b inside the inner face (an ellipse of the box)."""
    s = max(box[2] - box[0], box[3] - box[1])
    mask = np.zeros(img.shape[:2], np.uint8)
    cv2.ellipse(mask, (int(round((box[0] + box[2]) / 2)), int(round((box[1] + box[3]) / 2 + 0.05 * s))), (max(1, int(0.45 * s)), max(1, int(0.55 * s))), 0, 0, 360, 255, -1)
    x0, y0, x1, y1 = _roi(img.shape, box, 0.1)
    inside = mask[y0:y1, x0:x1] > 0
    if inside.sum() < 16: return None
    lab = cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2LAB).astype(np.float32)[inside]
    return np.concatenate([lab.mean(0), np.maximum(1.0, lab.std(0))])


def match_colour(img, area, box, have, want, strength):
    """The swapped face's L, a, b moved toward the original's (both steadied over time), only where the swap painted."""
    x0, y0, x1, y1 = _roi(img.shape, box, 0.7)
    if x1 - x0 < 4 or y1 - y0 < 4: return img
    lab = cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2LAB).astype(np.float32)
    ratio = np.clip(want[3:] / have[3:], 0.75, 1.35)
    moved = (lab - have[:3]) * ratio + want[:3]
    lab = lab + strength * (moved - lab)
    region = cv2.cvtColor(np.clip(lab, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR).astype(np.float32)
    a = area[y0:y1, x0:x1, None]
    out = img.copy()
    out[y0:y1, x0:x1] = (a * region + (1 - a) * img[y0:y1, x0:x1]).round().astype(np.uint8)
    return out


def steady_detail(dis, cur, before, after, area, box, amount):
    """The swapped face blended a little with its neighbours, each warped onto it by optical flow measured on the original
    frames, where the warp agrees with the original, only where the swap painted. cur/before/after: (original, swapped)."""
    x0, y0, x1, y1 = _roi(cur[0].shape, box, 0.45)
    if x1 - x0 < 16 or y1 - y0 < 16: return cur[1]
    grey = lambda img: np.ascontiguousarray(cv2.cvtColor(img[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY))
    g = grey(cur[0])
    gy, gx = np.mgrid[:y1 - y0, :x1 - x0].astype(np.float32)
    total = cur[1][y0:y1, x0:x1].astype(np.float32)
    weight = np.ones((y1 - y0, x1 - x0, 1), np.float32)
    for other in (before, after):
        if other is None: continue
        og = grey(other[0])
        flow = dis.calc(g, og, None)
        mx, my = gx + flow[..., 0], gy + flow[..., 1]
        warped = cv2.remap(other[1][y0:y1, x0:x1].astype(np.float32), mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        error = np.abs(cv2.remap(og.astype(np.float32), mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE) - g)
        trust = (np.exp(-(error / 14.0) ** 2) * amount)[..., None]
        total += trust * warped; weight += trust
    a = area[y0:y1, x0:x1, None]
    out = cur[1].copy()
    out[y0:y1, x0:x1] = (a * (total / weight) + (1 - a) * cur[1][y0:y1, x0:x1]).round().clip(0, 255).astype(np.uint8)
    return out


def command_fix(job):
    models = Models(job['models'])
    targets = [reference(models, path)[0] for path in job['target_refs']]
    source = reference(models, job['source'])[0]
    models.swap  # loads the session and its embedding map
    latent = source.reshape(1, -1) @ models._emap
    latent = (latent / np.linalg.norm(latent)).astype(np.float32)
    weight = float(job.get('codeformer_weight', 0.5))
    mix = float(job.get('codeformer_mix', 1.0))
    steady = job.get('steady') or {}
    stride = max(1, int(job.get('measure_stride', 1)))
    info = video_info(job['original'])
    width, height = info['width'], info['height']
    fps = job.get('fps') or info['fps']
    total = max(1, info['frames'])

    # 1. The target in each original frame: the face most like its references; while it is seen, the one that stays in place.
    found, last = [], None
    for index, original in enumerate(frames(job['original'], job.get('ffmpeg'))):
        seen = []
        for score, box, kps in faces(models, original):
            e = embed(models, original, kps)
            seen.append((max(float(np.dot(e, t)) for t in targets), (score, box, kps), e))
        likely = [s for s in seen if s[0] > IDENTIFY_MIN]
        target = None
        if likely:
            target = max(likely, key=lambda s: (iou(s[1][1], last) if last is not None else 0) + s[0])
        elif last is not None:
            # A face too small or turned to read clearly is still the target where it stays on the target's track.
            tracked = [s for s in seen if iou(s[1][1], last) > TRACK_IOU]
            if tracked: target = max(tracked, key=lambda s: iou(s[1][1], last))
        if target is not None: last = target[1][1]
        found.append((seen, target))
        if index % 6 == 0: say_progress(0.3 * (index + 1) / total)

    # 2. Its five points and box, smoothed over time so the swap does not shimmer with the detector's jitter.
    points = steady.get('points') or {}
    drift = points.get('max_drift')
    smooth = lambda values: steady_points(values, fps, float(points.get('min_cutoff', 1.2)), float(points.get('beta', 0.04)),
                                          None if drift is None else float(drift)) if points else values
    kps_s = smooth([t[1][2].astype(np.float32) if t else None for _, t in found])
    box_s = smooth([np.asarray(t[1][1], np.float32) if t else None for _, t in found])

    # 3. Paint: swap on the work frame, mix in CodeFormer, paste only the face's area onto the original, so no one else changes.
    first = os.path.splitext(job['swapped'])[0] + '-paint.mkv'
    out = writer(job['ffmpeg'], width, height, fps, ['-c:v', 'ffv1', '-pix_fmt', 'bgr0', first])
    colour = []
    work = frames(job['work'], job.get('ffmpeg'))
    for index, original in enumerate(frames(job['original'], job.get('ffmpeg'))):
        working = next(work, None)
        if working is None: working = original
        painted, kps = original, kps_s[index] if index < len(kps_s) else None
        if kps is not None:
            at = kps * (working.shape[1] / width)
            swapped = swap_face(models, working, at, latent)
            if mix > 0:
                restored = restore_face(models, swapped, at, weight)
                swapped = cv2.addWeighted(restored, mix, swapped, 1 - mix, 0) if mix < 1 else restored
            if swapped.shape[:2] != (height, width):
                swapped = cv2.resize(swapped, (width, height), interpolation=cv2.INTER_AREA)
            area = face_area(original.shape, kps)[..., None]
            painted = (area * swapped + (1 - area) * original).round().astype(np.uint8)
            colour.append((lab_stats(original, box_s[index]), lab_stats(painted, box_s[index])))
        else:
            colour.append(None)
        out.stdin.write(np.ascontiguousarray(painted).tobytes())
        if index % 6 == 0: say_progress(0.3 + 0.4 * (index + 1) / total)
    close(out)

    # 4. Steady its colour (toward the original's, both averaged over time) and its detail (neighbours by optical flow),
    #    then measure original against the result.
    radius = int(steady.get('colour_radius', 0))
    strength = float(steady.get('colour', 0))
    want = steady_series([c[0] if c and c[0] is not None and c[1] is not None else None for c in colour], radius) if strength > 0 else None
    have = steady_series([c[1] if c and c[0] is not None and c[1] is not None else None for c in colour], radius) if strength > 0 else None
    amount = float(steady.get('flow', 0))
    dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM) if amount > 0 else None
    out = writer(job['ffmpeg'], width, height, fps, ['-c:v', 'ffv1', '-pix_fmt', 'bgr0', job['swapped']])
    areas = {}
    def area_of(i):
        if i not in areas: areas[i] = face_area((height, width), kps_s[i])
        return areas[i]
    def prepared(i, pair):
        original, painted = pair
        if kps_s[i] is not None and want is not None and want[i] is not None:
            painted = match_colour(painted, area_of(i), box_s[i], have[i], want[i], strength)
        return original, painted
    rows = []
    def finish(i, before, cur, after):
        result = cur[1]
        if kps_s[i] is not None and dis is not None:
            near = lambda k, f: f if f is not None and kps_s[k] is not None else None
            result = steady_detail(dis, cur, near(i - 1, before), near(i + 1, after), area_of(i), box_s[i], amount)
        out.stdin.write(np.ascontiguousarray(result).tobytes())
        if i % stride == 0: rows.append(measure_fix(models, i, found[i], cur[0], result, source, targets))
        areas.pop(i - 1, None)
        if i % 6 == 0: say_progress(0.7 + 0.28 * (i + 1) / total)
    originals, painted_frames = frames(job['original'], job.get('ffmpeg')), frames(first, job.get('ffmpeg'))
    stream = zip(originals, painted_frames)
    before, index = None, 0
    cur = next(stream, None)
    if cur is not None: cur = prepared(0, cur)
    while cur is not None:
        after = next(stream, None)
        if after is not None: after = prepared(index + 1, after)
        finish(index, before, cur, after)
        before, cur, index = cur, after, index + 1
    close(out)
    originals.close(); painted_frames.close()  # releases the files, so Windows lets the paint pass go
    os.remove(first)
    with open(job['measure_out'], 'w', encoding='utf-8') as handle:
        json.dump({**info, 'fps': fps, 'stride': stride, 'frames': index, 'rows': rows}, handle)
    say_progress(1)


def measure_fix(models, i, found, original, swapped, source, targets):
    """One frame of the gate's measurements: the target's likeness before and after, its turn and mouth, and everyone else."""
    seen, target = found
    row = {'i': i, 'target': target is not None}
    if target is None: return row
    box, kps = target[1][1], target[1][2]
    row.update({'box': [round(float(x), 1) for x in box], 'before': round(float(np.dot(target[2], source)), 4),
                'before_sheet': round(target[0], 4), 'yaw_before': round(yaw(kps), 3)})
    after_all = faces(models, swapped)
    after = [f for f in after_all if iou(f[1], box) > 0.3]
    if not after:
        row['after'] = None
        return row
    face = max(after, key=lambda f: iou(f[1], box))
    e = embed(models, swapped, face[2])
    row.update({'after': round(float(np.dot(e, source)), 4), 'after_sheet': round(max(float(np.dot(e, t)) for t in targets), 4),
                'yaw_after': round(yaw(face[2]), 3), 'fixed_box': [round(float(x), 1) for x in face[1]],
                'expression': round(expression_change(models, original, box, swapped, face[1]), 4) if box[3] - box[1] >= MIN_EXPRESSION_PX else 0.0})
    # Everyone else must still be who they were.
    others = []
    for _, (score, obox, okps), oe in [s for s in seen if s is not target]:
        if obox[3] - obox[1] < MIN_BYSTANDER_PX: continue
        match = [f for f in after_all if iou(f[1], obox) > 0.3]
        if match:
            m = max(match, key=lambda f: iou(f[1], obox))
            others.append(float(np.dot(oe, embed(models, swapped, m[2]))))
    row['bystander_min'] = round(min(others), 4) if others else None
    return row


# --- composite ---

def command_composite(job):
    info = video_info(job['original'])
    width, height = info['width'], info['height']
    plan = job['frames']
    out = writer(job['ffmpeg'], width, height, job.get('fps') or info['fps'],
                 ['-c:v', 'libx264', '-crf', str(job.get('crf', 12)), '-preset', 'slow', '-pix_fmt', 'yuv420p', job['out']], audio_from=job['original'])
    swapped = frames(job['swapped'], job.get('ffmpeg'))
    total = max(1, len(plan))
    for index, original in enumerate(frames(job['original'], job.get('ffmpeg'))):
        fixed = next(swapped, None)
        step = plan[index] if index < len(plan) else None
        if fixed is None or not step or step['weight'] <= 0 or not step.get('ellipse'):
            out.stdin.write(np.ascontiguousarray(original).tobytes())
        else:
            if fixed.shape != original.shape: fixed = cv2.resize(fixed, (width, height), interpolation=cv2.INTER_AREA)
            e = step['ellipse']
            mask = np.zeros((height, width), np.float32)
            cv2.ellipse(mask, (int(round(e['cx'])), int(round(e['cy']))), (max(1, int(round(e['ax']))), max(1, int(round(e['ay'])))), 0, 0, 360, 1, -1)
            blur = int(e['blur']) | 1
            if blur > 1: mask = cv2.GaussianBlur(mask, (blur, blur), 0)
            alpha = (mask * float(step['weight']))[..., None]
            out.stdin.write(np.ascontiguousarray((fixed * alpha + original * (1 - alpha)).round().astype(np.uint8)).tobytes())
        if index % 12 == 0: say_progress(index / total)
    close(out)
    say_progress(1)


# --- contact sheet ---

def command_contact(job):
    side = int(job.get('tile', 256))
    rows = []
    for row in job['rows']:
        tiles = []
        for tile in row['tiles']:
            if tile.get('image'):
                img = read_image(tile['image'])
            else:
                capture = cv2.VideoCapture(tile['video'])
                capture.set(cv2.CAP_PROP_POS_FRAMES, int(tile['frame']))
                ok, img = capture.read(); capture.release()
                if not ok: img = np.zeros((side, side, 3), np.uint8)
            box = tile.get('box')
            if box is None and tile.get('image'):
                found = faces_for_contact(job, img)
                box = found
            if box is not None:
                x1, y1, x2, y2 = box; s = max(x2 - x1, y2 - y1) * 1.6; cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
                x1, y1 = int(max(0, cx - s / 2)), int(max(0, cy - s / 2)); x2, y2 = int(min(img.shape[1], cx + s / 2)), int(min(img.shape[0], cy + s / 2))
                img = img[y1:y2, x1:x2] if x2 > x1 and y2 > y1 else img
            h, w = img.shape[:2]; k = side / max(h, w)
            img = cv2.resize(img, (max(1, int(w * k)), max(1, int(h * k))), interpolation=cv2.INTER_CUBIC if k > 1 else cv2.INTER_AREA)
            canvas = np.full((side + 28, side, 3), 24, np.uint8)
            canvas[(side - img.shape[0]) // 2:(side - img.shape[0]) // 2 + img.shape[0], (side - img.shape[1]) // 2:(side - img.shape[1]) // 2 + img.shape[1]] = img
            cv2.putText(canvas, str(tile.get('label', ''))[:34], (6, side + 20), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (235, 235, 235), 1, cv2.LINE_AA)
            tiles.append(canvas)
        strip = np.concatenate(tiles, axis=1)
        header = np.full((30, strip.shape[1], 3), 40, np.uint8)
        cv2.putText(header, str(row.get('title', ''))[:90], (6, 21), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 1, cv2.LINE_AA)
        rows.append(np.concatenate([header, strip], axis=0))
    width = max(r.shape[1] for r in rows)
    sheet = np.concatenate([np.pad(r, ((0, 0), (0, width - r.shape[1]), (0, 0))) for r in rows], axis=0)
    ok, data = cv2.imencode('.jpg', sheet, [cv2.IMWRITE_JPEG_QUALITY, 90])
    data.tofile(job['out'])


_contact_models = {}


def faces_for_contact(job, img):
    models = _contact_models.setdefault('m', Models(job['models']))
    found = faces(models, img)
    return list(max(found, key=lambda f: f[1][2] - f[1][0])[1]) if found else None


COMMANDS = {'measure': command_measure, 'fix': command_fix, 'composite': command_composite, 'contact': command_contact}

if __name__ == '__main__':
    if len(sys.argv) != 3 or sys.argv[1] not in COMMANDS:
        raise SystemExit('usage: faces.py measure|fix|composite|contact <job.json>')
    with open(sys.argv[2], encoding='utf-8') as handle:
        COMMANDS[sys.argv[1]](json.load(handle))
