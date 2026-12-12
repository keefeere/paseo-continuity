import { describe, expect, it } from "vitest";
import { ContinuitySettingsSchema } from "./settings";

describe("ContinuitySettingsSchema", () => {
  it("defaults the Claude fallback row to non-asking auto mode and leaves Codex unchanged", () => {
    expect(ContinuitySettingsSchema.parse({}).chain).toEqual([
      { provider: "codex", model: null, modeId: "auto", thinkingOptionId: null },
      { provider: "claude", model: null, modeId: "auto", thinkingOptionId: null },
    ]);
  });

  it("preserves a user-saved Claude fallback mode", () => {
    const chain = [{ provider: "claude", model: null, modeId: "default", thinkingOptionId: null }];
    expect(ContinuitySettingsSchema.parse({ chain }).chain).toEqual(chain);
  });
});
