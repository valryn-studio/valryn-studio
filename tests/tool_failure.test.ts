import { expect, test } from "vitest";
import { redactProviderMessage, redactSecrets, toolFailure } from "../src/server/providers/redact";

const command = `Command failed: D:\\valryn-studio\\bundled\\ffmpeg\\ffmpeg.exe -v error -y -i ${"C:\\Users\\a\\Temp\\joined.mp4 ".repeat(30)}layered.mp4\n`;

test("a failed program's message is what it said, not the command it ran or the graph it repeats", () => {
  const graph = `movie=layer-00.mkv,fps=24[o0];\r\n${"[l0][o1]overlay=x=1:y=2[l1];\r\n".repeat(80)}`;
  const said = redactProviderMessage(
    `${command}Failed to avformat_open_input 'layer-00.mkv'\r\nFailed to set value '${graph}' for option 'filter_complex': End of file\r\nError parsing global options: End of file\r\n`,
  );
  expect(said).toBe(
    "ffmpeg failed: Failed to avformat_open_input 'layer-00.mkv'\nFailed to set the value for option 'filter_complex': End of file\nError parsing global options: End of file",
  );
});

test("a long output keeps its end, a silent one says so, and any other message is unchanged", () => {
  const long = redactProviderMessage(`${command}${"noise line\n".repeat(500)}the reason`);
  expect(long.startsWith("ffmpeg failed: ...")).toBe(true);
  expect(long.endsWith("the reason")).toBe(true);
  expect(long.length).toBeLessThan(1600);
  expect(toolFailure(command)).toBe("ffmpeg failed and gave no reason.");
  expect(toolFailure('Command failed: "C:\\Program Files\\Topaz Labs\\ffmpeg.exe" -i a\nno model')).toBe("ffmpeg failed: no model");
  expect(redactProviderMessage("x".repeat(900))).toHaveLength(500);
});

test("a provider's error code is kept while credentials beside the same words are not", () => {
  expect(redactSecrets("RunningHub could not report task 12: APIKEY_TASK_NOT_FOUND")).toContain("APIKEY_TASK_NOT_FOUND");
  expect(redactSecrets("TOKEN_INVALID")).toBe("TOKEN_INVALID");
  for (const text of [
    "apikey=ABCDEFGHIJKLMNOP",
    "token: abcdefgh12345678",
    "API_KEY_A1B2C3D4E5F6",
    "apiKey ab12cd34ef56ab78",
    `${command}secret=abcdefgh12345678`,
  ]) {
    expect(redactProviderMessage(text)).toContain("[redacted]");
  }
  expect(redactProviderMessage(`${command}secret=abcdefgh12345678`)).not.toContain("abcdefgh");
});
