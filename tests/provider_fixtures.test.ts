import { describe, it, expect } from "vitest";
import {
  ENDPOINT_FIXTURES,
  FAL_H3_REFERENCE_VIDEO_FIXTURE,
  FAL_H3_FRAME_VIDEO_FIXTURE,
  FAL_H3_TEXT_VIDEO_FIXTURE,
} from "../src/server/providers/fixtures";

/*
 * FAL rates are not compared here: cost.ts reads them from these fixtures, so an
 * equality check could not fail.
 */
describe("Endpoint fixtures provenance and rate consistency", () => {
  it("stores no credentials, tokens, or signed URLs", () => {
    const raw = JSON.stringify(ENDPOINT_FIXTURES);
    expect(raw).not.toMatch(/sk-[a-zA-Z0-9_-]{8,}/);
    expect(raw).not.toMatch(/key-[a-zA-Z0-9_-]{8,}/);
    expect(raw).not.toMatch(/https:\/\/[^"]+\?token=/);
    expect(raw).not.toMatch(/https:\/\/[^"]+\?sig=/);
  });

  it("bounds video durations to the 5–15s window", () => {
    expect(FAL_H3_REFERENCE_VIDEO_FIXTURE.supportedParams.durationRangeS).toEqual([5, 15]);
    expect(FAL_H3_FRAME_VIDEO_FIXTURE.supportedParams.durationRangeS).toEqual([5, 15]);
    expect(FAL_H3_TEXT_VIDEO_FIXTURE.supportedParams.durationRangeS).toEqual([5, 15]);
  });

  it("records provenance and names every known gap, verified or not", () => {
    for (const fixture of Object.values(ENDPOINT_FIXTURES)) {
      expect(fixture.retrievalDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(fixture.docUrl).toMatch(/^https:\/\//);
      expect(typeof fixture.pricing.verified).toBe("boolean");
      expect(fixture.behavioralNotes.promptExpansion).toBeDefined();
      expect(fixture.behavioralNotes.knownUnknowns.length).toBeGreaterThan(0);
    }
  });
});
