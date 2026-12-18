import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type ContinuitySettings } from "../shared/settings";
import { buildContinuePrompt, runFailover, type FailoverRequest } from "./failover";
import { ContinuityState } from "./state";
import { SwitchBroker } from "./switch-broker";

const row = (provider: string, model: string | null = null) => ({
  provider,
  model,
  modeId: null,
  thinkingOptionId: null,
});

const settings = (patch: Partial<ContinuitySettings> = {}): ContinuitySettings => ({
  ...DEFAULT_SETTINGS,
  chain: [row("pi", "a/one"), row("pi", "b/two"), row("pi", "c/three"), row("codex")],
  ...patch,
});

const piModels = (windows: Record<string, number> = {}) =>
  ["a/one", "b/two", "c/three"].map((id) => ({
    provider: "pi",
    id,
    label: id,
    ...(windows[id] ? { contextWindowMaxTokens: windows[id] } : {}),
  }));

/** A daemon with one agent on `model`, and the calls Continuity made to it. */
function fakeDaemon(options: {
  model?: string | null;
  usedTokens?: number;
  windows?: Record<string, number>;
  labels?: Record<string, string>;
  /** The failed agent's current mode. */
  modeId?: string | null;
  /** Mode IDs the codex provider offers. */
  codexModes?: string[];
} = {}) {
  const cards: Array<{ id: string; data: Record<string, unknown> }> = [];
  const send = vi.fn(async (_text: string) => {});
  const create = vi.fn(
    async (_options: {
      idempotencyKey: string;
      config: { provider: string; modeId?: string };
      prompt: string;
      labels: Record<string, string>;
    }) => ({
      id: "successor-12345678",
    }),
  );
  const paseo = {
    agents: {
      ref: () => ({
        refresh: async () => ({
          agent: {
            model: options.model === undefined ? "a/one" : options.model,
            currentModeId: options.modeId ?? null,
            labels: options.labels ?? {},
            ...(options.usedTokens === undefined
              ? {}
              : { lastUsage: { contextWindowUsedTokens: options.usedTokens } }),
          },
        }),
        send,
        timeline: {
          append: async (item: { id: string; data: Record<string, unknown> }) => {
            cards.push({ id: item.id, data: item.data });
          },
        },
      }),
    },
    providers: {
      snapshot: async () => ({
        entries: [
          { provider: "pi", enabled: true, status: "ready", models: piModels(options.windows) },
          {
            provider: "codex",
            enabled: true,
            status: "ready",
            models: [{ provider: "codex", id: "gpt", label: "GPT", isDefault: true }],
            modes: (options.codexModes ?? []).map((id) => ({ id, label: id })),
          },
        ],
      }),
    },
    workspaces: { ref: () => ({ agents: { create } }) },
  };
  return { paseo: paseo as never, cards, send, create };
}

/** A connected app that answers every switch request the same way. */
function appThat(broker: SwitchBroker, answer: { ok: boolean; error?: string }) {
  const requests: Array<{ agentId: string; provider: string; model: string }> = [];
  broker.subscribe(async (event) => {
    requests.push({ agentId: event.agentId, provider: event.provider, model: event.model });
    queueMicrotask(() => broker.report(event.requestId, answer.ok, answer.error ?? null));
  });
  return requests;
}

const request = (patch: Partial<FailoverRequest> = {}): FailoverRequest => ({
  agent: { id: "agent-1", workspaceId: "w1", provider: "pi", cwd: "/tmp/p", title: "Fix login" },
  turnId: "turn-1",
  timeline: [{ type: "user_message", text: "fix the login bug" }] as never,
  reason: "quota",
  evidence: "usage limit reached",
  ...patch,
});

const statuses = (cards: Array<{ data: Record<string, unknown> }>) => cards.map((card) => card.data.status);

describe("runFailover with several rows of one provider", () => {
  it("switches the model in the same chat and resumes the task", async () => {
    const daemon = fakeDaemon();
    const state = new ContinuityState();
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });

    const result = await runFailover(daemon.paseo, settings(), state, broker, request());

    expect(result.status).toBe("switched");
    expect(requests).toEqual([{ agentId: "agent-1", provider: "pi", model: "b/two" }]);
    expect(daemon.create).not.toHaveBeenCalled();
    expect(daemon.send).toHaveBeenCalledOnce();
    expect(daemon.send.mock.calls[0]![0]).toContain("switched from a/one to b/two");
    expect(statuses(daemon.cards)).toEqual(["switching", "switched"]);
    // Both cards are one row, distinct from the handoff row, so later switches do not replace it.
    expect(new Set(daemon.cards.map((card) => card.id)).size).toBe(1);
    expect(daemon.cards[0]!.id).not.toBe("transition");
    expect(daemon.cards[1]!.data).toMatchObject({ fromModel: "a/one", toModel: "b/two", toAgentId: null });
  });

  it("cools down only the exhausted model, so the next failure moves on to the third", async () => {
    const state = new ContinuityState();
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });

    await runFailover(fakeDaemon({ model: "a/one" }).paseo, settings(), state, broker, request());
    expect(state.isCoolingDown("pi/a/one")).toBe(true);
    expect(state.isCoolingDown("pi")).toBe(false);
    expect(state.isCoolingDown("pi/b/two")).toBe(false);

    await runFailover(fakeDaemon({ model: "b/two" }).paseo, settings(), state, broker, request());
    expect(requests.map((entry) => entry.model)).toEqual(["b/two", "c/three"]);
  });

  it("leaves the provider for a new agent once every model of it is cooling down", async () => {
    const daemon = fakeDaemon({ model: "c/three" });
    const state = new ContinuityState();
    state.coolDown("pi/a/one", Date.now() + 60_000);
    state.coolDown("pi/b/two", Date.now() + 60_000);
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });

    const result = await runFailover(daemon.paseo, settings(), state, broker, request());

    expect(result.status).toBe("created");
    expect(requests).toEqual([]);
    expect(daemon.create.mock.calls[0]![0].config.provider).toBe("codex/gpt");
    expect(daemon.send).not.toHaveBeenCalled();
  });

  it("stops after too many switches in a row without a completed turn", async () => {
    const state = new ContinuityState();
    const broker = new SwitchBroker();
    appThat(broker, { ok: true });
    const limited = settings({ maxConsecutiveFailovers: 2 });

    expect((await runFailover(fakeDaemon({ model: "a/one" }).paseo, limited, state, broker, request())).status).toBe("switched");
    expect((await runFailover(fakeDaemon({ model: "b/two" }).paseo, limited, state, broker, request())).status).toBe("switched");
    const third = fakeDaemon({ model: "c/three" });
    expect((await runFailover(third.paseo, limited, state, broker, request())).status).toBe("halted");
    expect(statuses(third.cards)).toEqual(["halted"]);

    // A completed turn proves the model works and resets the count.
    state.noteProgress("agent-1");
    expect(state.switchStreak("agent-1")).toBe(0);
  });

  it("continues in a new chat on the same model row when the conversation is too large", async () => {
    const daemon = fakeDaemon({ usedTokens: 400_000, windows: { "b/two": 200_000 } });
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });

    const result = await runFailover(daemon.paseo, settings(), new ContinuityState(), broker, request());

    expect(result.status).toBe("created");
    expect(requests).toEqual([]);
    expect(daemon.create.mock.calls[0]![0].config.provider).toBe("pi/b/two");
    expect(daemon.create.mock.calls[0]![0].prompt).toContain("fix the login bug");
    expect(daemon.cards.at(-1)!.data.detail).toContain("400k tokens");
  });

  it("applies the configured limit when the provider does not report context windows", async () => {
    const daemon = fakeDaemon({ usedTokens: 180_000 });
    const broker = new SwitchBroker();
    appThat(broker, { ok: true });
    const limited = settings({ inPlace: { enabled: true, maxContextTokens: 150_000, autoCompact: false } });

    expect((await runFailover(daemon.paseo, limited, new ContinuityState(), broker, request())).status).toBe("created");

    const roomy = fakeDaemon({ usedTokens: 120_000 });
    expect((await runFailover(roomy.paseo, limited, new ContinuityState(), broker, request())).status).toBe("switched");
  });

  it("switches in place when sizes are unknown", async () => {
    const daemon = fakeDaemon();
    const broker = new SwitchBroker();
    appThat(broker, { ok: true });
    expect((await runFailover(daemon.paseo, settings(), new ContinuityState(), broker, request())).status).toBe("switched");
  });

  it("falls back to a new chat on the same model when no app can switch it", async () => {
    const daemon = fakeDaemon();
    const result = await runFailover(daemon.paseo, settings(), new ContinuityState(), new SwitchBroker(), request());

    expect(result.status).toBe("created");
    expect(daemon.create.mock.calls[0]![0].config.provider).toBe("pi/b/two");
    expect(daemon.send).not.toHaveBeenCalled();
    expect(statuses(daemon.cards)).toEqual(["switching", "failed", "creating", "created"]);
  });

  it("falls back to a new chat when the provider refuses the model", async () => {
    const daemon = fakeDaemon();
    const broker = new SwitchBroker();
    appThat(broker, { ok: false, error: "model not found" });

    const result = await runFailover(daemon.paseo, settings(), new ContinuityState(), broker, request());

    expect(result.status).toBe("created");
    expect(daemon.cards.at(-1)!.data.detail).toContain("model not found");
  });

  it("creates a new agent for same-provider rows when in-place switching is off", async () => {
    const daemon = fakeDaemon();
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });
    const off = settings({ inPlace: { enabled: false, maxContextTokens: 0, autoCompact: false } });

    const result = await runFailover(daemon.paseo, off, new ContinuityState(), broker, request());

    expect(result.status).toBe("created");
    expect(requests).toEqual([]);
    expect(daemon.create.mock.calls[0]![0].config.provider).toBe("pi/b/two");
  });

  it("moves an overflowing chat to a new agent on the model it was switched to, without a cooldown", async () => {
    const daemon = fakeDaemon({ model: "b/two" });
    const state = new ContinuityState();
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });

    const result = await runFailover(
      daemon.paseo,
      settings(),
      state,
      broker,
      request({
        reason: "context_overflow",
        evidence: "prompt is too long",
        targetProvider: "pi",
        targetModel: "b/two",
        newAgentOnly: true,
      }),
    );

    // The agent already runs b/two: a fresh chat on that model with a condensed handoff is the cure.
    expect(result.status).toBe("created");
    expect(requests).toEqual([]);
    expect(daemon.create.mock.calls[0]![0].config.provider).toBe("pi/b/two");
    expect(daemon.send).not.toHaveBeenCalled();
    // The model works; only the conversation was too large.
    expect(state.isCoolingDown("pi/b/two")).toBe(false);
    expect(state.isCoolingDown("pi")).toBe(false);
  });
});

describe("runFailover manual switch", () => {
  it("switches to the named model of the same provider without sending a prompt", async () => {
    const daemon = fakeDaemon();
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });

    const result = await runFailover(
      daemon.paseo,
      settings(),
      new ContinuityState(),
      broker,
      request({ reason: "manual", evidence: "", turnId: null, targetProvider: "pi", targetModel: "c/three" }),
    );

    expect(result.status).toBe("switched");
    expect(requests.map((entry) => entry.model)).toEqual(["c/three"]);
    expect(daemon.send).not.toHaveBeenCalled();
  });

  it("does nothing when the named model is the one the agent already runs", async () => {
    const daemon = fakeDaemon({ model: "b/two" });
    const broker = new SwitchBroker();
    const requests = appThat(broker, { ok: true });

    const result = await runFailover(
      daemon.paseo,
      settings(),
      new ContinuityState(),
      broker,
      request({ reason: "manual", evidence: "", targetProvider: "pi", targetModel: "b/two" }),
    );

    expect(result.status).toBe("exhausted");
    expect(requests).toEqual([]);
    expect(daemon.create).not.toHaveBeenCalled();
  });

  it("reports a refused manual switch instead of creating an agent", async () => {
    const daemon = fakeDaemon();
    const broker = new SwitchBroker();
    appThat(broker, { ok: false, error: "model not found" });

    const result = await runFailover(
      daemon.paseo,
      settings(),
      new ContinuityState(),
      broker,
      request({ reason: "manual", evidence: "", targetProvider: "pi", targetModel: "c/three" }),
    );

    expect(result.status).toBe("failed");
    expect(daemon.create).not.toHaveBeenCalled();
  });
});

describe("runFailover creation idempotency", () => {
  const codexAgent = {
    id: "agent-1",
    workspaceId: "w1",
    provider: "codex",
    cwd: "/tmp/p",
    title: "Fix login",
  };

  it("uses a fresh key for every manual retry", async () => {
    const manual = request({
      reason: "manual",
      evidence: "",
      turnId: null,
      targetProvider: "codex",
      targetModel: "gpt",
    });

    const first = fakeDaemon({ model: "gpt" });
    const second = fakeDaemon({ model: "gpt" });
    await runFailover(first.paseo, settings(), new ContinuityState(), new SwitchBroker(), manual);
    await runFailover(second.paseo, settings(), new ContinuityState(), new SwitchBroker(), manual);

    const firstKey = first.create.mock.calls[0]![0].idempotencyKey;
    const secondKey = second.create.mock.calls[0]![0].idempotencyKey;
    expect(firstKey).toMatch(/^continuity:agent-1:manual:[0-9a-f-]+:codex\/gpt$/);
    expect(secondKey).toMatch(/^continuity:agent-1:manual:[0-9a-f-]+:codex\/gpt$/);
    expect(firstKey).not.toBe(secondKey);
  });

  it("keeps the key stable for the same automatic turn and target", async () => {
    const failure = request({
      agent: codexAgent,
      turnId: "turn-1",
      targetProvider: "pi",
      targetModel: "a/one",
    });

    const first = fakeDaemon({ model: "gpt" });
    const second = fakeDaemon({ model: "gpt" });
    await runFailover(first.paseo, settings(), new ContinuityState(), new SwitchBroker(), failure);
    await runFailover(second.paseo, settings(), new ContinuityState(), new SwitchBroker(), failure);

    expect(first.create.mock.calls[0]![0].idempotencyKey).toBe(
      second.create.mock.calls[0]![0].idempotencyKey,
    );
  });

  it("changes the key when the same turn retries on a different target", async () => {
    const base = { agent: codexAgent, turnId: "turn-1", targetProvider: "pi" };

    const first = fakeDaemon({ model: "gpt" });
    const second = fakeDaemon({ model: "gpt" });
    await runFailover(
      first.paseo,
      settings(),
      new ContinuityState(),
      new SwitchBroker(),
      request({ ...base, targetModel: "a/one" }),
    );
    await runFailover(
      second.paseo,
      settings(),
      new ContinuityState(),
      new SwitchBroker(),
      request({ ...base, targetModel: "b/two" }),
    );

    const firstKey = first.create.mock.calls[0]![0].idempotencyKey;
    const secondKey = second.create.mock.calls[0]![0].idempotencyKey;
    expect(firstKey).toContain(":pi/a/one");
    expect(secondKey).toContain(":pi/b/two");
    expect(firstKey).not.toBe(secondKey);
  });
});

describe("runFailover across providers", () => {
  it("still hands off to a new agent on the next provider", async () => {
    const daemon = fakeDaemon({ model: "gpt" });
    const state = new ContinuityState();
    const twoProviders = settings({ chain: [row("codex"), row("pi", "a/one")] });

    const result = await runFailover(
      daemon.paseo,
      twoProviders,
      state,
      new SwitchBroker(),
      request({ agent: { id: "agent-1", workspaceId: "w1", provider: "codex", cwd: "/tmp/p", title: null } }),
    );

    expect(result.status).toBe("created");
    expect(daemon.create.mock.calls[0]![0].config.provider).toBe("pi/a/one");
    // One row for the provider: the whole provider cools down, as before.
    expect(state.isCoolingDown("codex")).toBe(true);
    expect(statuses(daemon.cards)).toEqual(["creating", "created"]);
    expect(daemon.cards[0]!.id).toBe("transition");
  });
});

describe("runFailover successor mode", () => {
  // The agent runs pi/a/one; the next row is codex, whose row asks for "default".
  const chain = [{ ...row("codex"), modeId: "default" }, row("pi", "a/one")];
  const codexModes = ["plan", "default", "bypassPermissions"];

  it("keeps the failed agent's mode when keepMode is on and the target has it", async () => {
    const daemon = fakeDaemon({ modeId: "plan", codexModes });

    await runFailover(
      daemon.paseo,
      settings({ chain, keepMode: true }),
      new ContinuityState(),
      new SwitchBroker(),
      request(),
    );

    expect(daemon.create.mock.calls[0]![0].config.modeId).toBe("plan");
  });

  it("uses the row's mode when the target has no mode with the failed agent's ID", async () => {
    const daemon = fakeDaemon({ modeId: "build", codexModes });

    await runFailover(
      daemon.paseo,
      settings({ chain, keepMode: true }),
      new ContinuityState(),
      new SwitchBroker(),
      request(),
    );

    expect(daemon.create.mock.calls[0]![0].config.modeId).toBe("default");
  });

  it("uses the row's mode when keepMode is off", async () => {
    const daemon = fakeDaemon({ modeId: "plan", codexModes });

    await runFailover(daemon.paseo, settings({ chain }), new ContinuityState(), new SwitchBroker(), request());

    expect(daemon.create.mock.calls[0]![0].config.modeId).toBe("default");
  });
});

describe("buildContinuePrompt", () => {
  it("names the reason and both models", () => {
    const prompt = buildContinuePrompt({ reason: "rate_limit", fromModel: "a/one", toModel: "b/two" });
    expect(prompt).toContain("rate limited");
    expect(prompt).toContain("from a/one to b/two");
  });
});
