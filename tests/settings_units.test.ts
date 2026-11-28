import { describe, expect, it } from "vitest";
import { formatSize } from "../components/settings/units";

describe("Model sizes", () => {
  it("shows a small tool in MiB rather than 0.0 GiB, and anything from 1 GiB in GiB", () => {
    expect(formatSize(26_912_256)).toBe("26 MiB"); // deep-filter
    expect(formatSize(574_041_195)).toBe("547 MiB"); // Whisper large-v3-turbo
    expect(formatSize(2_009_901_495)).toBe("1.9 GiB"); // portable ComfyUI
    expect(formatSize(300)).toBe("1 MiB");
    expect(formatSize(0)).toBe("0 MiB");
  });
});
