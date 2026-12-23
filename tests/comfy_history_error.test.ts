import { describe, expect, it } from "vitest";
import { comfyHistoryError } from "../src/server/comfy/history-error";

describe("comfyHistoryError", () => {
  it("reports the execution_error, not the first event", () => {
    const entry = {
      status: {
        status_str: "error",
        messages: [
          ["execution_start", { prompt_id: "p", timestamp: 1 }],
          ["execution_cached", { nodes: [] }],
          [
            "execution_error",
            {
              node_id: "3",
              node_type: "Qwen3TTS",
              exception_type: "ModuleNotFoundError",
              exception_message: "No module named 'onnxruntime'",
            },
          ],
        ],
      },
    };
    expect(comfyHistoryError(entry)).toBe("ComfyUI node Qwen3TTS failed: ModuleNotFoundError: No module named 'onnxruntime'");
  });

  it("falls back when ComfyUI records no error event", () => {
    expect(comfyHistoryError({ status: { messages: [["execution_start", {}]] } })).toBe("ComfyUI execution error");
    expect(comfyHistoryError(undefined)).toBe("ComfyUI execution error");
  });
});
