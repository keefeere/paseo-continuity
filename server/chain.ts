import { LABEL, providerIdOf, sameModel } from "../shared/labels";
import type { ChainEntry, ContinuitySettings } from "../shared/settings";

export interface ChainPosition {
  chainId: string;
  sequence: number;
  consecutive: number;
}

/** Reads chain position from the failed agent's labels; an unlabeled agent starts a new chain. */
export function chainPositionFromLabels(
  agentId: string,
  labels: Readonly<Record<string, string>> | null | undefined,
): ChainPosition {
  const chainId = labels?.[LABEL.chainId];
  if (!chainId) {
    return { chainId: agentId, sequence: 0, consecutive: 0 };
  }
  return {
    chainId,
    sequence: toCount(labels[LABEL.sequence]),
    consecutive: toCount(labels[LABEL.consecutive]),
  };
}

function toCount(value: string | undefined): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

export type BreakerVerdict = { ok: true } | { ok: false; reason: string };

export const GLOBAL_WINDOW_MS = 10 * 60_000;
export const GLOBAL_MAX_FAILOVERS = 5;

export function checkBreaker(input: {
  position: ChainPosition;
  /** Whether the failed agent did useful work after its own handoff prompt. */
  madeProgress: boolean;
  settings: Pick<ContinuitySettings, "maxSwitchesPerChain" | "maxConsecutiveFailovers"> & {
    chainLength?: number;
  };
  recentFailovers: number;
}): BreakerVerdict {
  const { position, madeProgress, settings, recentFailovers } = input;
  if (position.sequence >= settings.maxSwitchesPerChain) {
    return {
      ok: false,
      reason: `Chain already switched ${position.sequence} times (limit ${settings.maxSwitchesPerChain}).`,
    };
  }
  const consecutive = madeProgress ? 0 : position.consecutive;
  const consecutiveLimit =
    settings.chainLength !== undefined && settings.chainLength > 0
      ? Math.min(settings.maxConsecutiveFailovers, settings.chainLength)
      : settings.maxConsecutiveFailovers;
  if (consecutive >= consecutiveLimit) {
    return {
      ok: false,
      reason: `${consecutive} consecutive failovers without progress (limit ${consecutiveLimit}).`,
    };
  }
  if (recentFailovers >= GLOBAL_MAX_FAILOVERS) {
    return {
      ok: false,
      reason: `${recentFailovers} failovers on this host in the last 10 minutes (limit ${GLOBAL_MAX_FAILOVERS}).`,
    };
  }
  return { ok: true };
}

export function nextConsecutive(position: ChainPosition, madeProgress: boolean): number {
  return (madeProgress ? 0 : position.consecutive) + 1;
}

export interface PickedRow {
  entry: ChainEntry;
  index: number;
  provider: string;
  /** The row's model, or the provider default; null when it could not be resolved. */
  model: string | null;
  /** The row names the agent's own provider, so the model can change inside the same chat. */
  sameProvider: boolean;
}

/**
 * Picks the next eligible chain row for an agent that runs `current`.
 *
 * Rows are read in chain order, starting after the agent's own row and wrapping around. The
 * agent's own target is never picked. A provider with a single row is one target whatever model
 * the agent runs, which keeps an account-wide quota from being retried on that provider's default
 * model. With `preferSameProvider`, rows of the agent's own provider win over other providers, so
 * the models of one provider are cycled before the work moves to another provider.
 */
export function pickNextRow(input: {
  current: { provider: string; model: string | null };
  chain: readonly ChainEntry[];
  /** Resolves a row to the model it would run; defaults to the row's own model. */
  resolveModel?: (entry: ChainEntry) => string | null;
  isCoolingDown: (row: PickedRow) => boolean;
  isAvailable: (row: PickedRow) => boolean;
  preferSameProvider?: boolean;
}): PickedRow | null {
  const current = providerIdOf(input.current.provider);
  const currentModel = input.current.model;
  const resolveModel = input.resolveModel ?? ((entry: ChainEntry) => entry.model);
  const rows: PickedRow[] = input.chain.map((entry, index) => {
    const provider = providerIdOf(entry.provider);
    return { entry, index, provider, model: resolveModel(entry), sameProvider: provider === current };
  });
  if (rows.length === 0) {
    return null;
  }

  const own = rows.filter((row) => row.sameProvider);
  // The row the agent runs now, and the row to start reading from.
  let currentRow: PickedRow | null = null;
  let start = 0;
  if (own.length === 1) {
    currentRow = own[0]!;
  } else if (own.length > 1) {
    currentRow =
      own.find((row) => sameModel(row.model, currentModel)) ?? (currentModel ? null : own[0]!);
    // An agent on a model outside the chain starts at its provider's first row.
    start = currentRow ? 0 : own[0]!.index;
  }
  if (currentRow) {
    start = currentRow.index + 1;
  }

  const eligible: PickedRow[] = [];
  for (let offset = 0; offset < rows.length; offset += 1) {
    const row = rows[(start + offset) % rows.length]!;
    if (row === currentRow) continue;
    if (row.sameProvider && sameModel(row.model, currentModel)) continue;
    if (input.isCoolingDown(row)) continue;
    if (!input.isAvailable(row)) continue;
    eligible.push(row);
  }
  if (input.preferSameProvider) {
    return eligible.find((row) => row.sameProvider) ?? eligible[0] ?? null;
  }
  return eligible[0] ?? null;
}

/** Share of a model's context window that a conversation may fill and still be switched to it. */
export const CONTEXT_WINDOW_HEADROOM = 0.8;

/**
 * The most tokens a conversation may hold to be switched to a model in place, or null when
 * neither the model's window nor a configured limit is known.
 */
export function contextLimit(input: {
  targetWindowTokens: number | null | undefined;
  maxContextTokens: number;
}): number | null {
  const limits: number[] = [];
  if (input.targetWindowTokens && input.targetWindowTokens > 0) {
    limits.push(Math.floor(input.targetWindowTokens * CONTEXT_WINDOW_HEADROOM));
  }
  if (input.maxContextTokens > 0) {
    limits.push(input.maxContextTokens);
  }
  return limits.length === 0 ? null : Math.min(...limits);
}
