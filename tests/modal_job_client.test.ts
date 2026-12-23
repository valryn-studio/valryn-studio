import { afterEach, describe, expect, it, vi } from "vitest";
import https from "node:https";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModalJobClient, modalControlPlaneUrlForTest } from "../src/server/modal/job-client";
import { redactProviderMessage } from "../src/server/providers/redact";

describe("durable Modal job endpoints", () => {
  it("derives the consolidated CPU control plane from the proxy and control-plane URLs", () => {
    const proxy = "https://workspace--valryn-studio-proxy.modal.run";
    expect(modalControlPlaneUrlForTest(proxy)).toBe("https://workspace--valryn-studio-job-control.modal.run");
    expect(modalControlPlaneUrlForTest("https://workspace--valryn-studio-control-plane.modal.run")).toBe(
      "https://workspace--valryn-studio-job-control.modal.run",
    );
  });

  it("refuses a non-Modal or unexpected endpoint", () => {
    expect(() => modalControlPlaneUrlForTest("https://example.com")).toThrow(/modal\.run/);
    expect(() => modalControlPlaneUrlForTest("https://workspace--other.modal.run")).toThrow(/valryn-studio/);
  });
});

describe("Modal job submission", () => {
  let dir: string | null = null;
  afterEach(async () => {
    vi.restoreAllMocks();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  /** Capture what the client sends, answering with `status` and `body`. */
  function captureRequests(status: number, body: unknown) {
    const sent: Array<{ headers: Record<string, string>; body: string }> = [];
    vi.spyOn(https, "request").mockImplementation(((_url: URL, options: any, onResponse: (res: any) => void) => {
      const chunks: Buffer[] = [];
      const req: any = new EventEmitter();
      req.write = (chunk: string | Buffer, done?: (error?: Error) => void) => {
        chunks.push(Buffer.from(chunk));
        done?.();
        return true;
      };
      req.end = (chunk?: string) => {
        if (chunk) chunks.push(Buffer.from(chunk));
        sent.push({ headers: options.headers, body: Buffer.concat(chunks).toString() });
        const res: any = new EventEmitter();
        res.statusCode = status;
        onResponse(res);
        // One byte at a time, as a slow network may: no character arrives whole.
        for (const byte of Buffer.from(JSON.stringify(body))) res.emit("data", Buffer.from([byte]));
        res.emit("end");
      };
      req.destroy = (error: Error) => req.emit("error", error);
      return req;
    }) as any);
    return sent;
  }

  it("streams each input as base64 inside one JSON body of the declared length", async () => {
    dir = await mkdtemp(join(tmpdir(), "valryn-modal-submit-"));
    // Lengths that leave every remainder of a 3-byte group, larger than one read.
    const files = [Buffer.alloc(3 * 64 * 1024 + 1, 7), Buffer.from("ab"), Buffer.from([0, 255, 128, 1])];
    const inputs = new Map<string, string>();
    for (const [index, bytes] of files.entries()) {
      const file = join(dir, `in-${index}.bin`);
      await writeFile(file, bytes);
      inputs.set(`input_${index}.bin`, file);
    }
    const sent = captureRequests(200, { call_id: "call-1" });
    const client = new ModalJobClient("https://ws--valryn-studio-proxy.modal.run", {
      modalTokenId: "wk-id",
      modalTokenSecret: "ws-secret",
    });

    expect(await client.submit("job-1", { "1": { class_type: "X" } }, inputs)).toBe("call-1");

    const body = JSON.parse(sent[0].body);
    expect(Number(sent[0].headers["Content-Length"])).toBe(Buffer.byteLength(sent[0].body));
    expect(body.job_id).toBe("job-1");
    expect(body.graph).toEqual({ "1": { class_type: "X" } });
    expect(Object.keys(body.inputs)).toEqual(["input_0.bin", "input_1.bin", "input_2.bin"]);
    files.forEach((bytes, index) => expect(Buffer.from(body.inputs[`input_${index}.bin`], "base64").equals(bytes)).toBe(true));
  });

  it("reads a reply whose characters were split between chunks", async () => {
    captureRequests(200, { status: "failed", error: "模型未找到 — ünïcode" });
    const client = new ModalJobClient("https://ws--valryn-studio-proxy.modal.run", {
      modalTokenId: "wk-id",
      modalTokenSecret: "ws-secret",
    });
    expect(((await client.status("job-1")) as any).error).toBe("模型未找到 — ünïcode");
  });

  it("tags a refusal with its HTTP status, so a job Modal never heard of is told apart", async () => {
    captureRequests(404, { detail: "job not found" });
    const client = new ModalJobClient("https://ws--valryn-studio-proxy.modal.run", {
      modalTokenId: "wk-id",
      modalTokenSecret: "ws-secret",
    });
    await expect(client.status("job-1")).rejects.toMatchObject({ status: 404 });
  });
});

describe("secret redaction", () => {
  it("removes the Modal proxy tokens Valryn sends, as well as CLI tokens and FAL keys", () => {
    const secrets = [
      "wk-AbCdEf0123456789abcdef",
      "ws-AbCdEf0123456789abcdefXYZ",
      "ak-AbCdEf0123456789abcdef",
      "as-AbCdEf0123456789abcdef",
      "7d3c9a52-1f4e-4c39-9a3b-2b8e6f0d4a11:0123456789abcdef0123456789abcdef",
    ];
    for (const secret of secrets) {
      for (const message of [`Modal-Secret: ${secret} failed`, `rejected ${secret}`, `Modal-Key=${secret}`]) {
        expect(redactProviderMessage(message)).not.toContain(secret);
      }
    }
    expect(redactProviderMessage("Modal control plane returned HTTP 503")).toBe("Modal control plane returned HTTP 503");
  });
});
