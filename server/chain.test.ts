import { describe, expect, it } from "vitest";
import { buildSuccessorTitle, modelIdOf, providerIdOf, rowKey, stripBadgePrefix } from "../shared/labels";
import { parseChain } from "../shared/chain-format";
import {
  checkBreaker,
  chainPositionFromLabels,
  contextLimit,
  nextConsecutive,
  pickNextRow,
  type PickedRow,
} from "./chain";
import { ContinuityState } from "./state";

const entry = (provider: string, model: string | null = null) => ({
  provider,
  model,
  modeId: null,
  thinkingOptionId: null,
});
const chain = [entry("codex"), entry("claude"), entry("opencode")];
const always = () => true;
const never = () => false;
const on = (provider: string, model: string | null = null) => ({ provider, model });
const target = (row: PickedRow | null) => (row ? `${row.provider}/${row.model ?? "default"}` : null);

describe("pickNextRow across providers", () => {
  it("picks the row after the current provider", () => {
    expect(pickNextRow({ current: on("codex"), chain, isCoolingDown: never, isAvailable: always })?.provider).toBe("claude");
  });
  it("wraps around and skips cooling-down providers", () => {
    const cooling = (row: PickedRow) => row.provider === "codex";
    expect(pickNextRow({ current: on("opencode"), chain, isCoolingDown: cooling, isAvailable: always })?.provider).toBe("claude");
  });
  it("starts from the top when the current provider is not in the chain", () => {
    expect(pickNextRow({ current: on("pi", "some-model"), chain, isCoolingDown: never, isAvailable: always })?.provider).toBe("codex");
  });
  it("returns null when everything else is exhausted or unavailable", () => {
    const cooling = (row: PickedRow) => row.provider === "claude";
    const available = (row: PickedRow) => row.provider !== "opencode";
    expect(pickNextRow({ current: on("codex"), chain, isCoolingDown: cooling, isAvailable: available })).toBeNull();
  });
  it("treats a provider with one row as one target, whatever model the agent runs", () => {
    expect(pickNextRow({ current: on("codex"), chain: [entry("codex")], isCoolingDown: never, isAvailable: always })).toBeNull();
    const pinned = [entry("codex", "gpt-a"), entry("claude")];
    expect(
      target(pickNextRow({ current: on("codex", "gpt-b"), chain: pinned, isCoolingDown: never, isAvailable: always })),
    ).toBe("claude/default");
  });
});

describe("pickNextRow with several rows of one provider", () => {
  const mixed = [entry("pi", "a/one"), entry("pi", "b/two"), entry("pi", "c/three"), entry("codex")];
  const pick = (
    current: { provider: string; model: string | null },
    options: { cooling?: string[]; prefer?: boolean; rows?: typeof mixed } = {},
  ) =>
    target(
      pickNextRow({
        current,
        chain: options.rows ?? mixed,
        isCoolingDown: (row) => (options.cooling ?? []).includes(`${row.provider}/${row.model ?? "default"}`),
        isAvailable: always,
        preferSameProvider: options.prefer ?? true,
      }),
    );

  it("moves to the next model of the same provider and marks it as in-place", () => {
    const row = pickNextRow({ current: on("pi", "a/one"), chain: mixed, isCoolingDown: never, isAvailable: always, preferSameProvider: true });
    expect(target(row)).toBe("pi/b/two");
    expect(row?.sameProvider).toBe(true);
  });
  it("matches the current model without regard to case", () => {
    expect(pick(on("pi", "B/Two"))).toBe("pi/c/three");
  });
  it("wraps around inside the provider before leaving it", () => {
    expect(pick(on("pi", "c/three"))).toBe("pi/a/one");
    expect(pick(on("pi", "c/three"), { cooling: ["pi/a/one"] })).toBe("pi/b/two");
  });
  it("leaves the provider only when all of its other models are cooling down", () => {
    const row = pickNextRow({
      current: on("pi", "c/three"),
      chain: mixed,
      isCoolingDown: (candidate) => candidate.provider === "pi",
      isAvailable: always,
      preferSameProvider: true,
    });
    expect(target(row)).toBe("codex/default");
    expect(row?.sameProvider).toBe(false);
  });
  it("follows plain chain order when same-provider rows are not preferred", () => {
    expect(pick(on("pi", "c/three"), { prefer: false })).toBe("codex/default");
    expect(pick(on("pi", "a/one"), { prefer: false })).toBe("pi/b/two");
  });
  it("returns to the provider's rows from another provider", () => {
    expect(pick(on("codex", "gpt"))).toBe("pi/a/one");
  });
  it("starts at the provider's first row when the agent runs a model outside the chain", () => {
    expect(pick(on("pi", "z/other"))).toBe("pi/a/one");
  });
  it("assumes the first row when the agent's model is unknown", () => {
    expect(pick(on("pi"))).toBe("pi/b/two");
  });
  it("never picks a second row that resolves to the model the agent already runs", () => {
    const rows = [entry("pi", "a/one"), entry("pi"), entry("codex")];
    const row = pickNextRow({
      current: on("pi", "a/one"),
      chain: rows,
      resolveModel: (candidate) => candidate.model ?? (candidate.provider === "pi" ? "a/one" : null),
      isCoolingDown: never,
      isAvailable: always,
      preferSameProvider: true,
    });
    expect(row?.provider).toBe("codex");
  });
});

describe("contextLimit", () => {
  it("keeps headroom below the target model's window", () => {
    expect(contextLimit({ targetWindowTokens: 200_000, maxContextTokens: 0 })).toBe(160_000);
  });
  it("uses the configured limit when the window is unknown, and the smaller of the two otherwise", () => {
    expect(contextLimit({ targetWindowTokens: null, maxContextTokens: 150_000 })).toBe(150_000);
    expect(contextLimit({ targetWindowTokens: 1_000_000, maxContextTokens: 150_000 })).toBe(150_000);
    expect(contextLimit({ targetWindowTokens: 100_000, maxContextTokens: 150_000 })).toBe(80_000);
  });
  it("has no limit when nothing is known", () => {
    expect(contextLimit({ targetWindowTokens: undefined, maxContextTokens: 0 })).toBeNull();
  });
});

describe("circuit breaker", () => {
  const settings = { maxSwitchesPerChain: 3, maxConsecutiveFailovers: 2 };
  const position = (sequence: number, consecutive: number) => ({ chainId: "c", sequence, consecutive });

  it("allows a fresh chain", () => {
    expect(checkBreaker({ position: position(0, 0), madeProgress: true, settings, recentFailovers: 0 }).ok).toBe(true);
  });
  it("halts at the per-chain switch limit", () => {
    expect(checkBreaker({ position: position(3, 0), madeProgress: true, settings, recentFailovers: 0 }).ok).toBe(false);
  });
  it("halts after consecutive switches without progress, but progress resets the counter", () => {
    expect(checkBreaker({ position: position(2, 2), madeProgress: false, settings, recentFailovers: 0 }).ok).toBe(false);
    expect(checkBreaker({ position: position(2, 2), madeProgress: true, settings, recentFailovers: 0 }).ok).toBe(true);
    expect(nextConsecutive(position(2, 2), true)).toBe(1);
    expect(nextConsecutive(position(1, 1), false)).toBe(2);
  });
  it("halts at the host-wide rate limit", () => {
    expect(checkBreaker({ position: position(0, 0), madeProgress: true, settings, recentFailovers: 5 }).ok).toBe(false);
  });
  it("caps consecutive limit by chainLength", () => {
    const customSettings = { maxSwitchesPerChain: 5, maxConsecutiveFailovers: 4, chainLength: 2 };
    expect(checkBreaker({ position: position(1, 1), madeProgress: false, settings: customSettings, recentFailovers: 0 }).ok).toBe(true);
    expect(checkBreaker({ position: position(2, 2), madeProgress: false, settings: customSettings, recentFailovers: 0 }).ok).toBe(false);
  });
  it("reads chain position from labels", () => {
    expect(chainPositionFromLabels("a1", {})).toEqual({ chainId: "a1", sequence: 0, consecutive: 0 });
    expect(
      chainPositionFromLabels("a2", { "continuity.chainId": "a1", "continuity.sequence": "2", "continuity.consecutive": "1" }),
    ).toEqual({ chainId: "a1", sequence: 2, consecutive: 1 });
  });
});

describe("ContinuityState", () => {
  it("claims an agent once and tracks cooldowns and the rate window", () => {
    let now = 1_000_000;
    const state = new ContinuityState(() => now);
    expect(state.claim("a")).toBe(true);
    expect(state.claim("a")).toBe(false);
    // A cooldown covers exactly its key: one model of a provider, or the provider as a whole.
    state.coolDown(rowKey("Claude", "Sonnet"), now + 60_000);
    expect(state.isCoolingDown("claude/sonnet")).toBe(true);
    expect(state.isCoolingDown("claude")).toBe(false);
    expect(state.isCoolingDown(rowKey("claude", "opus"))).toBe(false);
    state.coolDown(rowKey("codex"), now + 60_000);
    expect(state.isCoolingDown("codex")).toBe(true);
    now += 61_000;
    expect(state.isCoolingDown("claude/sonnet")).toBe(false);
    expect(state.isCoolingDown("codex")).toBe(false);
    state.recordFailover();
    expect(state.recentFailovers()).toBe(1);
    now += 11 * 60_000;
    expect(state.recentFailovers()).toBe(0);
  });

  it("handles inFlight concurrency lock correctly", () => {
    const state = new ContinuityState();
    expect(state.isInFlight("agent-1")).toBe(false);
    expect(state.startInFlight("agent-1")).toBe(true);
    expect(state.isInFlight("agent-1")).toBe(true);
    expect(state.startInFlight("agent-1")).toBe(false);
    state.finishInFlight("agent-1");
    expect(state.isInFlight("agent-1")).toBe(false);
    expect(state.startInFlight("agent-1")).toBe(true);
  });

  it("counts in-place switches until a turn completes and hands out the switch target once", () => {
    const state = new ContinuityState();
    expect(state.switchStreak("a")).toBe(0);
    expect(state.takeAwaitingTurn("a")).toBeNull();
    state.noteSwitch("a", { provider: "pi", model: "b/two" });
    state.noteSwitch("a", { provider: "pi", model: "c/three" });
    expect(state.switchStreak("a")).toBe(2);
    expect(state.takeAwaitingTurn("a")).toEqual({ provider: "pi", model: "c/three" });
    expect(state.takeAwaitingTurn("a")).toBeNull();
    state.markChainExhausted("a");
    state.noteProgress("a");
    expect(state.switchStreak("a")).toBe(0);
    expect(state.isChainExhausted("a")).toBe(false);
  });

  it("asks for compaction once until usage drops", () => {
    const state = new ContinuityState();
    expect(state.requestCompact("a")).toBe(true);
    expect(state.requestCompact("a")).toBe(false);
    state.clearCompactRequest("a");
    expect(state.requestCompact("a")).toBe(true);
  });

  it("tracks and clears exhausted chains and handled agents", () => {
    const state = new ContinuityState();
    expect(state.isChainExhausted("chain-1")).toBe(false);
    state.markChainExhausted("chain-1");
    expect(state.isChainExhausted("chain-1")).toBe(true);
    state.clearExhaustedChains();
    expect(state.isChainExhausted("chain-1")).toBe(false);

    expect(state.claim("agent-x")).toBe(true);
    expect(state.isHandled("agent-x")).toBe(true);
    state.clearHandled();
    expect(state.isHandled("agent-x")).toBe(false);
    expect(state.claim("agent-x")).toBe(true);
  });
});

describe("titles", () => {
  it("prefixes the provider badge and does not stack prefixes", () => {
    const first = buildSuccessorTitle({ provider: "claude", previousTitle: "Fix authentication", fallbackText: "", badges: true });
    expect(first).toBe("◆ Claude · Fix authentication");
    const second = buildSuccessorTitle({ provider: "codex", previousTitle: first, fallbackText: "", badges: true });
    expect(second).toBe("● Codex · Fix authentication");
    expect(stripBadgePrefix("✦ Gemini · Fix authentication")).toBe("Fix authentication");
  });
  it("labels Gemini models behind other providers as Gemini", () => {
    expect(
      buildSuccessorTitle({ provider: "opencode", model: "google/gemini-2.5-pro", previousTitle: "X", fallbackText: "", badges: true }),
    ).toBe("✦ Gemini · X");
  });
  it("falls back to the first user message when there is no title", () => {
    expect(buildSuccessorTitle({ provider: "claude", previousTitle: null, fallbackText: "fix   the login bug", badges: false })).toBe("fix the login bug");
  });
  it("normalizes provider IDs with lowercasing and trimming", () => {
    expect(providerIdOf("Claude/sonnet")).toBe("claude");
    expect(providerIdOf("  OpenCode  ")).toBe("opencode");
    expect(providerIdOf("codex")).toBe("codex");
  });
  it("keeps the model in row keys and reads it from provider/model IDs", () => {
    expect(rowKey("Pi", "OpenAI-Codex/GPT")).toBe("pi/openai-codex/gpt");
    expect(rowKey("pi/ignored", null)).toBe("pi");
    expect(modelIdOf("pi/openai-codex/gpt")).toBe("openai-codex/gpt");
    expect(modelIdOf("codex")).toBeNull();
  });
});

describe("parseChain", () => {
  it("parses provider/model:mode lists", () => {
    expect(parseChain("codex:auto, opencode/google/gemini-2.5-pro:build")).toEqual([
      { provider: "codex", model: null, modeId: "auto", thinkingOptionId: null },
      { provider: "opencode", model: "google/gemini-2.5-pro", modeId: "build", thinkingOptionId: null },
    ]);
  });
  it("rejects single-entry chains and garbage", () => {
    expect(typeof parseChain("codex")).toBe("string");
    expect(typeof parseChain("codex, ???")).toBe("string");
  });
});
