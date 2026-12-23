import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildAukEnhanceGraph } from "../src/server/comfy/graphs/auk";
import { aukJob, aukPython, enhanceWithAuk } from "../src/server/media/auk";

/* AuK as a process of its own: which Python it runs on, what it is told, and how its process is read. Node stands in for Python; no model runs. */
let root: string;
let models: string;
const portable = () => join(root, "python_embeded", "python.exe");
const venv = (name: string) =>
  join(root, "ComfyUI", name, ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
const put = async (file: string) => {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "");
  return file;
};
const yes = async () => true;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "valryn-auk-"));
  models = join(root, "ComfyUI", "models");
  await mkdir(models, { recursive: true });
  vi.stubEnv("VALRYN_AUK_PYTHON", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

test("AuK runs on the Python beside its ComfyUI: the portable one, or a virtual environment", async () => {
  const backend = { url: "http://127.0.0.1:8188", models_dir: models };
  expect(await aukPython(backend, yes)).toBeNull();
  const second = await put(venv("venv"));
  expect(await aukPython(backend, yes)).toBe(second);
  const first = await put(venv(".venv"));
  expect(await aukPython(backend, yes)).toBe(first);
  await put(portable());
  expect(await aukPython({ ...backend, url: "http://localhost:8188" }, yes)).toBe(portable());
  // One without AuK installed is passed over.
  expect(await aukPython(backend, async (python) => python !== portable())).toBe(first);
  expect(await aukPython(backend, async () => false)).toBeNull();
});

test("AuK is not run here for a ComfyUI on another machine or with no models folder, and VALRYN_AUK_PYTHON names the only Python tried", async () => {
  await put(portable());
  expect(await aukPython({ url: "http://192.168.1.20:8188", models_dir: models }, yes)).toBeNull();
  expect(await aukPython({ url: "http://127.0.0.1:8188", models_dir: null }, yes)).toBeNull();
  expect(await aukPython(null, yes)).toBeNull();
  const mine = await put(join(root, "mine", "python.exe"));
  vi.stubEnv("VALRYN_AUK_PYTHON", mine);
  expect(await aukPython({ url: "http://127.0.0.1:8188", models_dir: models }, yes)).toBe(mine);
  vi.stubEnv("VALRYN_AUK_PYTHON", join(root, "missing.exe"));
  expect(await aukPython({ url: "http://127.0.0.1:8188", models_dir: models }, yes)).toBeNull();
});

test("the process is told what the ComfyUI graph tells the nodes", () => {
  const graph = buildAukEnhanceGraph({ audio: "piece.wav", seconds: 3, modelsDir: models, prefix: "x" });
  const job = aukJob(models, [{ input: "piece.wav", output: "out.wav", seconds: 3 }]);
  const { engine: _engine, input_audio: _audio, generation_seconds, use_prompt_enhancer, ...sampling } = graph["3"].inputs;
  expect(use_prompt_enhancer).toBe(false);
  expect(job.pieces[0].seconds).toBe(generation_seconds);
  expect(job).toMatchObject(sampling);
  // Its two models take turns on the GPU without being kept in RAM, so cpu_offload is not its setting.
  const { checkpoint_path, qwen_path, config_path: _config, cpu_offload: _offload, ...loader } = graph["1"].inputs;
  expect(job).toMatchObject({
    ...loader,
    checkpoint: checkpoint_path,
    encoder: qwen_path,
    config: join(dirname(checkpoint_path), "config.yaml"),
  });
  expect(job).not.toHaveProperty("cpu_offload");
});

/** A stand-in for the script: reads the job and runs `body` with it. */
const script = async (body: string) => {
  const file = join(root, "stand-in.mjs");
  await writeFile(file, `import fs from 'node:fs'; const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));\n${body}`);
  return (job: string) => [file, job];
};
const pieces = () => [1, 2].map((n) => ({ input: join(root, `in-${n}.wav`), output: join(root, `out-${n}.wav`), seconds: n }));

test("every piece is enhanced in one process, counted as it finishes, with nothing fetched", async () => {
  const done: number[] = [];
  await enhanceWithAuk({
    python: process.execPath,
    modelsDir: models,
    pieces: pieces(),
    work: root,
    onPiece: (count) => done.push(count),
    args: await script(
      `console.log('Loading'); job.pieces.forEach((piece, i) => { fs.writeFileSync(piece.output, process.env.HF_HUB_OFFLINE ?? ''); console.log('piece ' + (i + 1)); });`,
    ),
  });
  expect(done).toEqual([1, 2]);
  expect(await readFile(join(root, "out-2.wav"), "utf8")).toBe("1");
});

test("a failed process says why, and one that saves nothing is a failure", async () => {
  const run = async (body: string) =>
    enhanceWithAuk({ python: process.execPath, modelsDir: models, pieces: pieces(), work: root, args: await script(body) });
  await expect(run(`console.error('loading\\ntorch.OutOfMemoryError: CUDA out of memory'); process.exitCode = 1;`)).rejects.toThrow(
    "AuK stopped (exit 1): torch.OutOfMemoryError: CUDA out of memory",
  );
  await expect(run(`fs.writeFileSync(job.pieces[0].output, 'x');`)).rejects.toThrow("AuK saved no audio.");
});

test("canceling ends the process", async () => {
  const controller = new AbortController();
  const late = join(root, "late.txt");
  const running = enhanceWithAuk({
    python: process.execPath,
    modelsDir: models,
    pieces: pieces(),
    work: root,
    signal: controller.signal,
    onPiece: () => controller.abort(new Error("Canceled.")),
    args: await script(`console.log('piece 1'); setTimeout(() => fs.writeFileSync(${JSON.stringify(late)}, 'x'), 1500);`),
  });
  await expect(running).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(existsSync(late)).toBe(false);
}, 15_000);

test("the encoder is gone from the GPU before the DiT is loaded, and neither passes through AuK's own loader", async () => {
  // A source assertion: what the script loads is only observable with a GPU and 19 GB of weights.
  const text = await readFile(join(process.cwd(), "scripts", "auk-enhance.py"), "utf8");
  const order = ["model.text_encoder = None", "torch.cuda.empty_cache()", "model.transformer = Flux2Edit("].map((line) =>
    text.indexOf(line),
  );
  expect(order.every((at) => at > 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(text).not.toContain("AukInfer(");
});
