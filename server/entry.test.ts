import type { PaseoApi } from "./protocol-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { DEFAULT_SETTINGS, type ContinuitySettings } from "../shared/settings";

type SettingsState =
  | { status: "ready"; values: ContinuitySettings }
  | { status: "invalid"; error: string };
type TurnHook = (event: unknown, context: { paseo: PaseoApi }) => Promise<void>;
interface Read {
  limit: number;
}

const row = (provider: string) => ({ provider, model: null, modeId: null, thinkingOptionId: null });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Starts the plugin entry on `settings` and records the timeline reads it makes. */
async function start(settings: Promise<SettingsState>) {
  let turnHook: TurnHook | undefined;
  const server = {
    registerSettings: () => ({ read: () => settings, subscribe: () => () => {} }),
    addHook: (name: string, handler: TurnHook) => {
      if (name === "agent.turn.after") turnHook = handler;
    },
    handle: () => {},
  } as unknown as PluginServerContext;
  contribute(server);
  await settle();

  const reads: Read[] = [];
  const paseo = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async (options: Read) => {
            reads.push(options);
            return { entries: [{ turnId: "t1", item: { type: "user_message", text: "fix it" } }] };
          },
        },
      }),
    },
  } as unknown as PaseoApi;

  /** Ends a turn of agent a1 with a spent-quota error. */
  const failTurn = async () => {
    await turnHook!(
      {
        agent: { id: "a1", workspaceId: null, parentAgentId: null, provider: "codex", cwd: "/tmp", title: null },
        turnId: "t1",
        outcome: { kind: "failed", error: { message: "You exceeded your current quota" } },
      },
      { paseo },
    );
    await settle();
  };
  return { failTurn, reads };
}

/** A failover reads the whole timeline (limit 0) after the failed turn (limit 1). */
const failedOver = (reads: Read[]) => reads.some((read) => read.limit === 0);

describe("Continuity entry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Until the user's settings are known, a failover could start an agent on a provider the
  // user never put in their chain, so nothing fails over.
  it("does not fail over before the settings load", async () => {
    const { failTurn, reads } = await start(new Promise<SettingsState>(() => {}));
    await failTurn();
    expect(failedOver(reads)).toBe(false);
  });

  it("does not fail over when the settings are invalid, and logs that failover is off", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { failTurn, reads } = await start(Promise.resolve({ status: "invalid", error: "bad envelope" }));
    await failTurn();
    expect(failedOver(reads)).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("failover is off"), "bad envelope");
  });

  // A missing settings file reads as "ready" with the schema defaults.
  it("fails over on the default settings", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { failTurn, reads } = await start(Promise.resolve({ status: "ready", values: DEFAULT_SETTINGS }));
    await failTurn();
    expect(failedOver(reads)).toBe(true);
  });

  it("fails over on a configured chain", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const values = { ...DEFAULT_SETTINGS, chain: [row("codex"), row("pi")] };
    const { failTurn, reads } = await start(Promise.resolve({ status: "ready", values }));
    await failTurn();
    expect(failedOver(reads)).toBe(true);
  });
});
