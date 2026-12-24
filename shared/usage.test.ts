import { describe, expect, it } from "vitest";
import { isLowQuota, summarizeQuota, type UsageProvider } from "./usage";

const providers: UsageProvider[] = [
  {
    providerId: "codex",
    status: "available",
    windows: [
      { label: "5h", usedPct: 90 },
      { label: "Weekly", remainingPct: 60, resetsAt: "2026-10-05T00:00:00Z" },
    ],
  },
  { providerId: "claude", status: "error", windows: [{ label: "5h", remainingPct: 1 }] },
  {
    providerId: "opencode-go:account-hash",
    status: "available",
    windows: [
      { label: "Rolling", remainingPct: 40 },
      { label: "Weekly", usedPct: 85 },
      { label: "Monthly", remainingPct: 70 },
    ],
  },
];

describe("summarizeQuota", () => {
  it("picks the tightest window and derives remaining from used", () => {
    expect(summarizeQuota(providers, "codex/gpt-5")).toEqual({
      remainingPct: 10,
      windowLabel: "5h",
      resetsAt: null,
    });
  });

  it.each(["opencode-go/step-5", "opencode-go/deepseek-v4.1-flash"])(
    "matches an OpenCode Go model to its hashed usage report: %s",
    (model) => {
      expect(summarizeQuota(providers, "opencode", model)).toEqual({
        remainingPct: 15,
        windowLabel: "Weekly",
        resetsAt: null,
      });
    },
  );

  it.each(["unavailable", "available"] as const)(
    "prefers the OpenCode Go report when the generic report comes first: %s",
    (status) => {
      const reports: UsageProvider[] = [
        {
          providerId: "opencode",
          status,
          windows: [{ label: "Generic", remainingPct: 90 }],
        },
        providers[2],
      ];
      expect(summarizeQuota(reports, "opencode", "opencode-go/step-5")).toEqual({
        remainingPct: 15,
        windowLabel: "Weekly",
        resetsAt: null,
      });
    },
  );

  it("returns null when multiple OpenCode Go reports could match", () => {
    const reports: UsageProvider[] = [
      providers[2],
      {
        providerId: "opencode-go:another-account-hash",
        status: "available",
        windows: [{ label: "Weekly", remainingPct: 80 }],
      },
    ];
    expect(summarizeQuota(reports, "opencode", "opencode-go/step-5")).toBeNull();
  });

  it("does not fall back to the generic report for an OpenCode Go model", () => {
    expect(
      summarizeQuota(
        [{ providerId: "opencode", status: "available", windows: [{ label: "Generic", remainingPct: 90 }] }],
        "opencode",
        "opencode-go/step-5",
      ),
    ).toBeNull();
  });

  it("does not match other OpenCode models to the OpenCode Go report", () => {
    expect(summarizeQuota(providers, "opencode", "other-provider/model")).toBeNull();
    expect(summarizeQuota(providers, "opencode")).toBeNull();
  });

  it("returns null for unavailable or unknown providers", () => {
    expect(summarizeQuota(providers, "claude")).toBeNull();
    expect(summarizeQuota(providers, "gemini")).toBeNull();
  });
});

describe("isLowQuota", () => {
  it("compares against the threshold and ignores unknown usage", () => {
    expect(isLowQuota({ remainingPct: 15, windowLabel: "5h", resetsAt: null }, 15)).toBe(true);
    expect(isLowQuota({ remainingPct: 16, windowLabel: "5h", resetsAt: null }, 15)).toBe(false);
    expect(isLowQuota(null, 15)).toBe(false);
  });
});
