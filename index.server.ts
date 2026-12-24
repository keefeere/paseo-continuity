import type { PaseoApi } from "./server/protocol-types";
import type { PluginHookAgent, PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  failoverNowRpc,
  getSettingsRpc,
  switchRequestsSubscription,
  switchResultRpc,
} from "./shared/contracts";
import { DEFAULT_SETTINGS, continuitySettings, type ContinuitySettings } from "./shared/settings";
import { classifyTurn, detectContextOverflow } from "./server/classify";
import {
  errorText,
  formatTokens,
  loadTimeline,
  loadTurn,
  rowsOfProvider,
  runFailover,
  type FailoverRequest,
  type FailoverResult,
} from "./server/failover";
import { ContinuityState } from "./server/state";
import { SwitchBroker } from "./server/switch-broker";

interface TurnEvent {
  agent: PluginHookAgent;
  turnId: string | null;
  outcome: PluginTurnOutcome;
}

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(continuitySettings);
  const state = new ContinuityState();
  const broker = new SwitchBroker();
  // No chain until the settings load, and none while they are invalid: the default chain
  // could start an agent on a provider the user never put in their chain. A missing
  // settings file reads as ready with the defaults.
  let settings: ContinuitySettings = { ...DEFAULT_SETTINGS, chain: [] };
  let stopped = false;

  void settingsHandle.read().then((current) => {
    if (current.status === "ready") {
      settings = current.values;
    } else {
      console.error("[continuity] settings invalid, failover is off until they are fixed:", current.error);
    }
  });
  const unsubscribe = settingsHandle.subscribe((next) => {
    if (next.status === "ready") {
      settings = next.values;
      state.clearExhaustedChains();
      state.clearHandled();
    }
  });

  /** Sends /compact when a finished turn left the conversation above the in-place limit. */
  const compactAhead = async (paseo: PaseoApi, agent: PluginHookAgent) => {
    const { enabled, autoCompact, maxContextTokens } = settings.inPlace;
    if (!enabled || !autoCompact || maxContextTokens <= 0) return;
    // Only chats that can be switched in place need to stay small.
    if (rowsOfProvider(settings.chain, agent.provider) < 2) return;
    const handle = paseo.agents.ref(agent.id);
    const usedTokens = (await handle.refresh())?.agent.lastUsage?.contextWindowUsedTokens;
    if (usedTokens === undefined || usedTokens <= maxContextTokens) {
      state.clearCompactRequest(agent.id);
      return;
    }
    if (!state.requestCompact(agent.id)) return;
    const commands = await handle.commands();
    if (!commands.commands.some((command) => command.name === "compact")) {
      console.log("[continuity] agent has no /compact command, not compacting", agent.id);
      return;
    }
    console.log("[continuity] compacting ahead of a model switch", {
      agentId: agent.id,
      usedTokens: formatTokens(usedTokens),
      limit: formatTokens(maxContextTokens),
    });
    await handle.send("/compact");
  };

  const handleTurn = async (event: TurnEvent, paseo: PaseoApi) => {
    const agentId = event.agent.id;
    const turn = await loadTurn(paseo, agentId, event.turnId).catch((error: unknown) => {
      console.error("[continuity] could not read the turn", agentId, errorText(error));
      return [];
    });
    const switchedTo = state.takeAwaitingTurn(agentId);
    const classification = classifyTurn(event.outcome, turn, settings.triggers);

    let request: Omit<FailoverRequest, "agent" | "turnId" | "timeline">;
    if (classification) {
      request = {
        reason: classification.class,
        evidence: classification.evidence,
        ...(classification.resetAt === undefined ? {} : { resetAt: classification.resetAt }),
      };
    } else {
      // The first turn after an in-place switch failed because the conversation does not fit the
      // new model: move to a new chat on that model with a condensed handoff.
      const overflow = switchedTo ? detectContextOverflow(event.outcome, turn) : null;
      if (!switchedTo || overflow === null) {
        if (event.outcome.kind === "completed") {
          state.noteProgress(agentId);
          await compactAhead(paseo, event.agent).catch((error: unknown) => {
            console.error("[continuity] could not compact", agentId, errorText(error));
          });
        }
        return;
      }
      request = {
        reason: "context_overflow",
        evidence: overflow,
        targetProvider: switchedTo.provider,
        targetModel: switchedTo.model,
        newAgentOnly: true,
      };
    }
    if (settings.chain.length < 2) return;

    console.log("[continuity] failover triggered", {
      agentId,
      provider: event.agent.provider,
      class: request.reason,
      evidence: request.evidence,
    });
    const timeline = await loadTimeline(paseo, agentId).catch((error: unknown) => {
      console.error("[continuity] could not read the timeline", agentId, errorText(error));
      return turn;
    });
    const result = await runFailover(paseo, settings, state, broker, {
      agent: event.agent,
      turnId: event.turnId,
      timeline,
      ...request,
    });
    if (result.status === "created") {
      state.claim(agentId);
    } else {
      // Without a successor (switched in place, exhausted, halted, failed) the agent stays
      // eligible: it keeps running, or the user retries once they change the chain.
      state.release(agentId);
    }
  };

  server.addHook("agent.turn.after", async (event, { paseo }) => {
    if (stopped || !settings.enabled) return;
    if (event.outcome.kind === "canceled") return;
    if (event.agent.parentAgentId !== null && !settings.includeSubagents) return;
    const agentId = event.agent.id;
    if (state.isHandled(agentId) || !state.startInFlight(agentId)) return;

    // Detached: reading history and creating an agent can outlast the hook.
    void handleTurn(event, paseo)
      .catch((error: unknown) => {
        state.release(agentId);
        console.error("[continuity] failover crashed", agentId, errorText(error));
      })
      .finally(() => {
        state.finishInFlight(agentId);
      });
  });

  // Not async: a subscription closes when its handler's promise settles.
  server.handle(switchRequestsSubscription, (_input, { push, signal }) => {
    const leave = broker.subscribe(push);
    console.log("[continuity] app connected for model switches", { apps: broker.subscriberCount });
    signal.addEventListener(
      "abort",
      () => {
        leave();
        console.log("[continuity] app disconnected", { apps: broker.subscriberCount });
      },
      { once: true },
    );
  });

  server.handle(switchResultRpc, async ({ requestId, ok, error }) => {
    return { accepted: broker.report(requestId, ok, error) };
  });

  server.handle(getSettingsRpc, async (): Promise<ContinuitySettings> => {
    return settings;
  });

  server.handle(
    failoverNowRpc,
    async ({ agentId, targetProvider, targetModel, handoff }, { paseo }): Promise<FailoverResult> => {
      if (settings.chain.length < 2 && !targetProvider) {
        return { status: "skipped", newAgentId: null, message: "Configure at least two rows in the fallback chain." };
      }
      if (!state.startInFlight(agentId)) {
        return { status: "skipped", newAgentId: null, message: "Failover is already in progress for this agent." };
      }
      try {
        const handle = paseo.agents.ref(agentId);
        const refreshed = await handle.refresh();
        if (!refreshed) {
          return { status: "failed", newAgentId: null, message: `Agent ${agentId} was not found.` };
        }
        const timeline = await loadTimeline(paseo, agentId);
        const agent = refreshed.agent;
        const result = await runFailover(paseo, settings, state, broker, {
          agent: {
            id: agent.id,
            workspaceId: agent.workspaceId ?? null,
            provider: agent.provider,
            cwd: agent.cwd,
            title: agent.title,
          },
          turnId: null,
          timeline,
          reason: "manual",
          evidence: "",
          ...(targetProvider ? { targetProvider } : {}),
          ...(targetModel ? { targetModel } : {}),
          ...(handoff ? { handoff } : {}),
        });
        if (result.status === "created") {
          state.claim(agentId);
        } else {
          state.release(agentId);
        }
        return result;
      } catch (error) {
        state.release(agentId);
        return { status: "failed", newAgentId: null, message: errorText(error) };
      } finally {
        state.finishInFlight(agentId);
      }
    },
  );

  return () => {
    stopped = true;
    unsubscribe();
    broker.dispose();
  };
}
