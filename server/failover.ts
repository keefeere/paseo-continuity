import { randomUUID } from "node:crypto";
import type { AgentTimelineItem, PaseoApi } from "./protocol-types";
import {
  TRANSITION_KIND,
  TRANSITION_ROW_ID,
  TRANSITION_VERSION,
  type FailureClass,
  type TransitionCard,
} from "../shared/contracts";
import {
  LABEL,
  buildSuccessorTitle,
  modelIdOf,
  providerIdOf,
  rowKey,
  sameModel,
} from "../shared/labels";
import type { ChainEntry, ContinuitySettings } from "../shared/settings";
import {
  checkBreaker,
  chainPositionFromLabels,
  contextLimit,
  pickNextRow,
  type PickedRow,
} from "./chain";
import { summarizeTimeline } from "./summarize";
import { writeHandoffFile } from "./handoff-file";
import { buildHandoffPrompt } from "./serialize";
import type { ContinuityState } from "./state";
import type { SwitchBroker } from "./switch-broker";
import { latestTurnItems, userMessages } from "./timeline";

export interface FailedAgent {
  id: string;
  workspaceId: string | null;
  provider: string;
  cwd: string;
  title: string | null;
}

export interface FailoverRequest {
  agent: FailedAgent;
  turnId: string | null;
  timeline: readonly AgentTimelineItem[];
  reason: FailureClass;
  evidence: string;
  resetAt?: number;
  /** Continue on this provider even if the chain would pick another or it is cooling down. */
  targetProvider?: string;
  /** With `targetProvider`, the model of the row to continue on. */
  targetModel?: string;
  handoff?: "inline" | "file";
  /** Continue in a new agent even when the target is another model of the agent's own provider. */
  newAgentOnly?: boolean;
}

export type FailoverResult =
  | { status: "created"; newAgentId: string; message: string }
  | { status: "switched"; newAgentId: null; message: string }
  | { status: "failed" | "exhausted" | "halted" | "skipped"; newAgentId: null; message: string };

interface ResolvedTarget {
  entry: ChainEntry;
  provider: string;
  model: string;
  modeId: string | undefined;
  thinkingOptionId: string | undefined;
  sameProvider: boolean;
  /** The model's context window in tokens, when the provider's catalog states it. */
  windowTokens: number | null;
}

/** What the provider catalog says about models, or permissive answers when it could not be read. */
interface Catalog {
  ready(provider: string): boolean;
  /** Maps an alias to the catalog's own model ID; unknown IDs pass through. */
  canonical(provider: string, model: string): string;
  defaultModel(provider: string): string | null;
  windowTokens(provider: string, model: string): number | null;
  /** `preferred` wins when the provider lists a mode with that ID; then `wanted`, then the default. */
  modeFor(provider: string, wanted: string | null, preferred?: string | null): string | undefined;
}

const TAIL_BUDGET_WITH_SUMMARY = 15_000;
/** How long the daemon waits for an app to change the model. */
const SWITCH_TIMEOUT_MS = 20_000;

const REASON_TEXT: Record<FailureClass, string> = {
  quota: "its usage quota is exhausted",
  rate_limit: "it is rate limited",
  overloaded: "the provider is overloaded",
  manual: "a manual switch was requested",
  context_overflow: "the conversation did not fit the model",
};

const log = (...args: unknown[]) => console.log("[continuity]", ...args);

export async function runFailover(
  paseo: PaseoApi,
  settings: ContinuitySettings,
  state: ContinuityState,
  broker: SwitchBroker,
  request: FailoverRequest,
): Promise<FailoverResult> {
  const { agent, reason } = request;
  const fromProvider = providerIdOf(agent.provider);

  const oldHandle = paseo.agents.ref(agent.id);
  const [refreshed, catalog] = await Promise.all([
    oldHandle.refresh().catch((error: unknown) => {
      log("could not refresh failed agent", agent.id, errorText(error));
      return null;
    }),
    loadCatalog(paseo, agent.cwd),
  ]);
  const reportedModel = refreshed?.agent.model ?? modelIdOf(agent.provider);
  const fromModel = reportedModel ? catalog.canonical(fromProvider, reportedModel) : null;
  const card = cardWriter(paseo, agent.id, {
    reason,
    evidence: request.evidence,
    fromProvider,
    fromModel,
  });

  if (reason === "quota" || reason === "rate_limit" || reason === "overloaded") {
    const minutes =
      reason === "quota" ? settings.cooldownMinutes.quota : settings.cooldownMinutes.rateLimit;
    const until = request.resetAt ?? Date.now() + minutes * 60_000;
    if (fromModel) {
      state.coolDown(rowKey(fromProvider, fromModel), until);
    }
    // A provider with one row is one target: its other models share the limit as far as we know.
    if (!fromModel || rowsOfProvider(settings.chain, fromProvider) <= 1) {
      state.coolDown(fromProvider, until);
    }
  }

  const labels = refreshed?.agent.labels ?? {};
  const position = chainPositionFromLabels(agent.id, labels);
  const isSuccessor = Boolean(labels[LABEL.chainId]);
  const madeProgress = !isSuccessor || userMessages(request.timeline).length > 1;
  // Switches without a completed turn in between: handoffs counted in labels, plus in-place ones.
  const stalled = (madeProgress ? 0 : position.consecutive) + state.switchStreak(agent.id);

  // Manual attempts clear the exhausted state so the user can retry after changing settings.
  if (reason === "manual") {
    state.clearExhaustedChains();
  } else if (state.isChainExhausted(position.chainId)) {
    log("chain already exhausted, skipping auto-failover", position.chainId);
    return {
      status: "exhausted",
      newAgentId: null,
      message: "All rows in the chain have been tried. Add a row to your Fallback chain and use /continuity or the composer pill to retry.",
    };
  }

  const breaker = checkBreaker({
    position: { ...position, consecutive: stalled },
    madeProgress: false,
    settings: {
      ...settings,
      chainLength: settings.chain.length,
    },
    recentFailovers: state.recentFailovers(),
  });
  if (!breaker.ok) {
    state.markChainExhausted(position.chainId);
    await card({ status: "halted", detail: breaker.reason });
    return { status: "halted", newAgentId: null, message: breaker.reason };
  }

  const target = resolveTarget(settings, state, catalog, {
    provider: fromProvider,
    model: fromModel,
    ...(request.targetProvider ? { forcedProvider: request.targetProvider } : {}),
    ...(request.targetModel ? { forcedModel: request.targetModel } : {}),
    preferSameProvider: settings.inPlace.enabled && !request.newAgentOnly,
    // A new chat on the model the agent already runs is the cure for an overflowing one.
    allowCurrentModel: request.newAgentOnly === true,
    ...(settings.keepMode && refreshed?.agent.currentModeId
      ? { keepModeId: refreshed.agent.currentModeId }
      : {}),
  });
  if (!target) {
    state.markChainExhausted(position.chainId);
    const message = "No fallback row is available (all are cooling down, unavailable, or unconfigured).";
    await card({ status: "exhausted", detail: message });
    return { status: "exhausted", newAgentId: null, message };
  }

  // Why the switch did not stay in this chat; shown on the successor's card.
  let handoffNote: string | null = null;
  if (target.sameProvider && settings.inPlace.enabled && !request.newAgentOnly) {
    const usedTokens = refreshed?.agent.lastUsage?.contextWindowUsedTokens;
    const limit = contextLimit({
      targetWindowTokens: target.windowTokens,
      maxContextTokens: settings.inPlace.maxContextTokens,
    });
    if (usedTokens !== undefined && limit !== null && usedTokens > limit) {
      handoffNote = `The conversation holds about ${formatTokens(usedTokens)} tokens, above the ${formatTokens(limit)} limit for switching to ${target.model} in this chat, so it continues in a new chat with a condensed handoff.`;
    } else {
      const switchCard = cardWriter(
        paseo,
        agent.id,
        { reason, evidence: request.evidence, fromProvider, fromModel },
        // One chat can switch many times; each switch keeps its own row.
        `switch-${Date.now().toString(36)}`,
      );
      await switchCard({ status: "switching", toProvider: target.provider, toModel: target.model });
      const outcome = await broker.request(
        { agentId: agent.id, provider: target.provider, model: target.model },
        SWITCH_TIMEOUT_MS,
      );
      if (outcome.ok) {
        state.recordFailover();
        state.noteSwitch(agent.id, { provider: target.provider, model: target.model });
        const switched = `Switched this chat from ${fromModel ?? fromProvider} to ${target.model}.`;
        if (reason === "manual") {
          await switchCard({ status: "switched", toProvider: target.provider, toModel: target.model });
          log("switched model in place", { agent: agent.id, model: target.model, reason });
          return { status: "switched", newAgentId: null, message: switched };
        }
        // Sending comes last: the resumed turn can end at once, and its hook is ignored while
        // this failover still holds the agent.
        await switchCard({ status: "switched", toProvider: target.provider, toModel: target.model });
        log("switched model in place", { agent: agent.id, model: target.model, reason });
        try {
          await oldHandle.send(buildContinuePrompt({ reason, fromModel, toModel: target.model }));
        } catch (error) {
          const message = `${switched} Could not resume the task automatically: ${errorText(error)}`;
          await switchCard({
            status: "failed",
            toProvider: target.provider,
            toModel: target.model,
            detail: message,
          });
          return { status: "failed", newAgentId: null, message };
        }
        return { status: "switched", newAgentId: null, message: `${switched} The task continues here.` };
      }
      const refusal = `Could not switch this chat to ${target.model}: ${outcome.error}.`;
      log(refusal);
      if (reason === "manual") {
        await switchCard({
          status: "failed",
          toProvider: target.provider,
          toModel: target.model,
          detail: refusal,
        });
        return { status: "failed", newAgentId: null, message: refusal };
      }
      await switchCard({
        status: "failed",
        toProvider: target.provider,
        toModel: target.model,
        detail: `${refusal} Continuing in a new chat instead.`,
      });
      handoffNote = refusal;
    }
  }

  await card({ status: "creating", toProvider: target.provider, toModel: target.model });

  const budget =
    settings.contextMode === "full" ? settings.budgets.fullChars : settings.budgets.automaticChars;
  const meta = {
    fromAgentId: agent.id,
    fromProvider: fromModel ? `${fromProvider}/${fromModel}` : fromProvider,
    cwd: agent.cwd,
    reason,
    evidence: request.evidence,
  };
  const summary = await summarizeTimeline(paseo, settings, agent, request.timeline, meta);
  // With a summary, keep only a short verbatim tail as ground truth next to it.
  const handoffBody = buildHandoffPrompt(
    request.timeline,
    meta,
    summary ? Math.min(budget, TAIL_BUDGET_WITH_SUMMARY) : budget,
  );
  const handoffText = summary
    ? `## Summary of the work so far (written by ${summary.by})\n\n${summary.text}\n\n${handoffBody}`
    : handoffBody;
  let prompt = handoffText;
  if (request.handoff === "file") {
    try {
      prompt = await writeHandoffFile(agent.cwd, agent.id, handoffText);
    } catch (error) {
      log("could not write handoff file, sending inline", errorText(error));
    }
  }
  const title = buildSuccessorTitle({
    provider: target.provider,
    model: target.model,
    previousTitle: agent.title,
    fallbackText: userMessages(request.timeline)[0] ?? "",
    badges: settings.titleBadges,
  });
  const sequence = position.sequence + 1;

  try {
    const workspace = agent.workspaceId
      ? paseo.workspaces.ref(agent.workspaceId)
      : await paseo.workspaces.open(agent.cwd);
    // A manual retry is a new user action, so it needs a fresh key. Reusing the
    // old key with a different handoff, title or target makes Paseo reject the
    // creation with agent_request_key_conflict.
    const attempt = request.turnId ?? `manual:${randomUUID()}`;
    const idempotencyKey = `continuity:${agent.id}:${attempt}:${target.provider}/${target.model}`;
    const created = await workspace.agents.create({
      idempotencyKey,
      config: {
        provider: `${target.provider}/${target.model}`,
        ...(target.modeId ? { modeId: target.modeId } : {}),
        ...(target.thinkingOptionId ? { thinkingOptionId: target.thinkingOptionId } : {}),
      },
      title,
      prompt,
      labels: {
        [LABEL.chainId]: position.chainId,
        [LABEL.previousAgentId]: agent.id,
        [LABEL.provider]: target.provider,
        [LABEL.sequence]: String(sequence),
        [LABEL.consecutive]: String(stalled + 1),
        [LABEL.reason]: reason,
      },
    });
    state.recordFailover();
    await card({
      status: "created",
      toProvider: target.provider,
      toModel: target.model,
      toAgentId: created.id,
      toTitle: title,
      detail: handoffNote,
    });
    log("created successor", { from: agent.id, to: created.id, provider: target.provider, reason });
    return {
      status: "created",
      newAgentId: created.id,
      message: `Continued in ${title} (${created.id.slice(0, 8)}).`,
    };
  } catch (error) {
    const message = `Could not create the ${target.provider} agent: ${errorText(error)}`;
    log(message);
    await card({
      status: "failed",
      toProvider: target.provider,
      toModel: target.model,
      detail: message,
    });
    return { status: "failed", newAgentId: null, message };
  }
}

/** The message that resumes work after the model of a chat was switched. */
export function buildContinuePrompt(input: {
  reason: FailureClass;
  fromModel: string | null;
  toModel: string;
}): string {
  const from = input.fromModel ? `from ${input.fromModel} ` : "";
  return [
    `[Paseo Continuity] The previous turn stopped before it finished: ${REASON_TEXT[input.reason]}.`,
    `The model of this chat was switched ${from}to ${input.toModel}.`,
    "Continue the task from where it stopped. Do not redo work that is already complete.",
  ].join(" ");
}

export function rowsOfProvider(chain: readonly ChainEntry[], provider: string): number {
  const id = providerIdOf(provider);
  return chain.filter((entry) => providerIdOf(entry.provider) === id).length;
}

function resolveTarget(
  settings: ContinuitySettings,
  state: ContinuityState,
  catalog: Catalog,
  input: {
    provider: string;
    model: string | null;
    forcedProvider?: string;
    forcedModel?: string;
    preferSameProvider: boolean;
    allowCurrentModel: boolean;
    /** The failed agent's mode, kept on a target that has it (`keepMode`). */
    keepModeId?: string;
  },
): ResolvedTarget | null {
  const resolveModel = (entry: ChainEntry) => {
    const provider = providerIdOf(entry.provider);
    return entry.model ? catalog.canonical(provider, entry.model) : catalog.defaultModel(provider);
  };
  const resolved = (row: PickedRow): ResolvedTarget | null => {
    if (!row.model) {
      log("no model for fallback provider", row.provider);
      return null;
    }
    return {
      entry: row.entry,
      provider: row.provider,
      model: row.model,
      modeId: catalog.modeFor(row.provider, row.entry.modeId, input.keepModeId),
      thinkingOptionId: row.entry.thinkingOptionId ?? undefined,
      sameProvider: row.sameProvider,
      windowTokens: catalog.windowTokens(row.provider, row.model),
    };
  };

  if (input.forcedProvider) {
    // The user named the target: cooldowns do not apply, and it may be the agent's own provider.
    const provider = providerIdOf(input.forcedProvider);
    const wanted = input.forcedModel ? catalog.canonical(provider, input.forcedModel) : null;
    const entry = settings.chain.find(
      (candidate) =>
        providerIdOf(candidate.provider) === provider &&
        (wanted === null || sameModel(resolveModel(candidate), wanted)),
    ) ?? { provider, model: wanted, modeId: null, thinkingOptionId: null };
    const model = wanted ?? resolveModel(entry);
    const sameProvider = provider === input.provider;
    const isCurrent = sameProvider && sameModel(model, input.model);
    if (!catalog.ready(provider) || (isCurrent && !input.allowCurrentModel)) {
      return null;
    }
    return resolved({ entry, index: -1, provider, model, sameProvider });
  }

  const rejected = new Set<number>();
  for (;;) {
    const row = pickNextRow({
      current: { provider: input.provider, model: input.model },
      chain: settings.chain,
      resolveModel,
      isCoolingDown: (candidate) =>
        state.isCoolingDown(candidate.provider) ||
        (candidate.model !== null && state.isCoolingDown(rowKey(candidate.provider, candidate.model))),
      isAvailable: (candidate) => !rejected.has(candidate.index) && catalog.ready(candidate.provider),
      preferSameProvider: input.preferSameProvider,
    });
    if (!row) {
      return null;
    }
    const target = resolved(row);
    if (target) {
      return target;
    }
    rejected.add(row.index);
  }
}

async function loadCatalog(paseo: PaseoApi, cwd: string): Promise<Catalog> {
  const snapshot = await paseo.providers.snapshot({ cwd }).catch((error: unknown) => {
    log("provider snapshot failed", errorText(error));
    return null;
  });
  const entries = new Map((snapshot?.entries ?? []).map((entry) => [entry.provider, entry]));
  const selectable = (provider: string) =>
    entries.get(provider)?.models?.filter((model) => model.isSelectable !== false) ?? [];
  const find = (provider: string, model: string) =>
    (entries.get(provider)?.models ?? []).find(
      (candidate) =>
        sameModel(candidate.id, model) ||
        (candidate.aliases ?? []).some((alias) => sameModel(alias, model)),
    );
  return {
    ready(provider) {
      const info = entries.get(provider);
      // Without a snapshot we cannot tell; let the switch or creation fail visibly instead.
      return snapshot === null || (info !== undefined && info.enabled !== false && info.status === "ready");
    },
    canonical: (provider, model) => find(provider, model)?.id ?? model,
    defaultModel(provider) {
      const models = selectable(provider);
      return models.find((candidate) => candidate.isDefault)?.id ?? models[0]?.id ?? null;
    },
    windowTokens: (provider, model) => find(provider, model)?.contextWindowMaxTokens ?? null,
    modeFor(provider, wanted, preferred) {
      const info = entries.get(provider);
      const modes = info?.modes ?? [];
      // Unlike `wanted`, a kept mode needs the provider to list it: mode IDs differ between harnesses.
      if (preferred && modes.some((mode) => mode.id === preferred)) {
        return preferred;
      }
      const modeId =
        wanted && (modes.length === 0 || modes.some((mode) => mode.id === wanted))
          ? wanted
          : (info?.defaultModeId ?? undefined);
      return modeId ?? undefined;
    },
  };
}

function cardWriter(
  paseo: PaseoApi,
  agentId: string,
  base: Pick<TransitionCard, "reason" | "evidence" | "fromProvider" | "fromModel">,
  rowId: string = TRANSITION_ROW_ID,
) {
  return async (patch: Partial<TransitionCard> & Pick<TransitionCard, "status">) => {
    const data: TransitionCard = {
      toProvider: null,
      toModel: null,
      toAgentId: null,
      toTitle: null,
      detail: null,
      ...base,
      ...patch,
      at: new Date().toISOString(),
    };
    try {
      await paseo.agents.ref(agentId).timeline.append({
        type: "plugin",
        id: rowId,
        kind: TRANSITION_KIND,
        version: TRANSITION_VERSION,
        data,
      });
    } catch (error) {
      log("could not append transition card", agentId, errorText(error));
    }
  };
}

/** Loads the full canonical timeline; a handoff to a new agent is built from it. */
export async function loadTimeline(paseo: PaseoApi, agentId: string): Promise<AgentTimelineItem[]> {
  const page = await paseo.agents
    .ref(agentId)
    .timeline.refetch({ direction: "tail", limit: 0, projection: "canonical" });
  return page.entries.map((entry) => entry.item as AgentTimelineItem);
}

/**
 * Loads the items of the turn that just ended. The hook payload carries no history, so the turn
 * is read back from the timeline. Empty when it cannot be read.
 */
export async function loadTurn(
  paseo: PaseoApi,
  agentId: string,
  turnId: string | null,
): Promise<AgentTimelineItem[]> {
  const page = await paseo.agents
    .ref(agentId)
    .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  if (turnId === null) {
    return [...latestTurnItems(page.entries.map((entry) => entry.item as AgentTimelineItem))];
  }
  return page.entries
    .filter((entry) => entry.turnId === turnId)
    .map((entry) => entry.item as AgentTimelineItem);
}

export function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
