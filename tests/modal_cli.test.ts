import { EventEmitter } from "events";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("child_process", () => ({ spawn: vi.fn() }));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, default: { ...actual, existsSync: vi.fn(() => true) } };
});

import { spawn } from "child_process";
import { MODAL_RUN_STARTED, runModalCli } from "../src/server/compute/modal-cli";

function childResult(code: number, stderr = "") {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  queueMicrotask(() => {
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.emit("close", code);
  });
  return child;
}

describe("Modal CLI environment recovery", () => {
  beforeEach(() => vi.mocked(spawn).mockReset());

  it("lets uv rebuild a venv whose launcher points at a removed Python install", async () => {
    vi.mocked(spawn)
      .mockImplementationOnce(() =>
        childResult(
          101,
          "Unable to create process using 'C:\\Users\\person\\Python312\\python.exe -m modal token new'"
        )
      )
      .mockImplementationOnce(() => childResult(0));

    const result = await runModalCli(["token", "new", "--no-verify"]);

    expect(result.ok).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(vi.mocked(spawn).mock.calls[1][0]).toBe("uv");
    expect(vi.mocked(spawn).mock.calls[1][1]).toEqual(
      expect.arrayContaining(["run", "--project", expect.any(String), "python", "-m", "modal"])
    );
    expect(vi.mocked(spawn).mock.calls[1][2]).toMatchObject({
      env: expect.objectContaining({
        UV_CACHE_DIR: expect.stringContaining(".uv-cache"),
        UV_PYTHON_INSTALL_DIR: expect.stringContaining(".uv-python"),
        UV_PROJECT_ENVIRONMENT: expect.stringContaining(".uv-venv"),
        UV_MANAGED_PYTHON: "1",
      }),
    });
  });

  it("does not repeat a real Modal authentication failure through uv", async () => {
    vi.mocked(spawn).mockImplementationOnce(() =>
      childResult(1, "Token authentication failed")
    );

    const result = await runModalCli(["token", "new", "--no-verify"]);

    expect(result.ok).toBe(false);
    expect(result.error).toBe("Token authentication failed");
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});

describe("a detached modal run", () => {
  beforeEach(() => vi.mocked(spawn).mockReset());

  /*
    `modal run --detach` streams the run's logs until the function ends, so a
    staging that takes minutes timed out here and was reported failed while it
    went on staging on Modal. Once the run's URL is printed the run is Modal's.
  */
  it("answers started when the run's URL is printed, and lets the client go", async () => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    queueMicrotask(() => child.stdout.emit("data", Buffer.from("✓ Initialized. View run at https://modal.com/apps/ws/main/ap-123")));
    vi.mocked(spawn).mockImplementationOnce(() => child);

    const result = await runModalCli(["run", "--detach", "modal_app.py::download_models"], 200, MODAL_RUN_STARTED);
    expect(result.ok).toBe(true);
    expect(child.kill).toHaveBeenCalled();
  });

  it("still fails a run that never starts", async () => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    vi.mocked(spawn).mockImplementationOnce(() => child);

    const result = await runModalCli(["run", "--detach", "modal_app.py::download_models"], 50, MODAL_RUN_STARTED);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/);
  });
});
