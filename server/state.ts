import { GLOBAL_WINDOW_MS } from "./chain";

/** What Continuity switched an agent to in place, kept until the next turn proves it works. */
export interface InPlaceTarget {
  provider: string;
  model: string;
}

/**
 * In-memory failover state for one plugin process. Lost on reload or daemon
 * restart; durable chain counters live in agent labels instead.
 */
export class ContinuityState {
  private readonly handled = new Set<string>();
  private readonly inFlight = new Set<string>();
  private readonly cooldowns = new Map<string, number>();
  private failoverTimes: number[] = [];
  /** Chains where all providers are cooling down or unavailable. */
  private readonly exhaustedChains = new Set<string>();
  /** In-place switches in a row without a completed turn, per agent. */
  private readonly inPlaceStreak = new Map<string, number>();
  private readonly awaitingTurn = new Map<string, InPlaceTarget>();
  private readonly compactRequested = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Claims an agent for failover. Returns false if it was already claimed. */
  claim(agentId: string): boolean {
    if (this.handled.has(agentId)) {
      return false;
    }
    this.handled.add(agentId);
    return true;
  }

  release(agentId: string): void {
    this.handled.delete(agentId);
  }

  isHandled(agentId: string): boolean {
    return this.handled.has(agentId);
  }

  /** Marks an agent as having started an active failover attempt. */
  startInFlight(agentId: string): boolean {
    if (this.inFlight.has(agentId)) {
      return false;
    }
    this.inFlight.add(agentId);
    return true;
  }

  finishInFlight(agentId: string): void {
    this.inFlight.delete(agentId);
  }

  isInFlight(agentId: string): boolean {
    return this.inFlight.has(agentId);
  }

  /** `key` is a `rowKey`: a provider, or one model of a provider. */
  coolDown(key: string, until: number): void {
    const id = key.trim().toLowerCase();
    this.cooldowns.set(id, Math.max(until, this.cooldowns.get(id) ?? 0));
  }

  isCoolingDown(key: string): boolean {
    const until = this.cooldowns.get(key.trim().toLowerCase());
    return until !== undefined && until > this.now();
  }

  /** Records an in-place switch; the next turn of the agent runs on `target`. */
  noteSwitch(agentId: string, target: InPlaceTarget): void {
    this.inPlaceStreak.set(agentId, this.switchStreak(agentId) + 1);
    this.awaitingTurn.set(agentId, target);
  }

  switchStreak(agentId: string): number {
    return this.inPlaceStreak.get(agentId) ?? 0;
  }

  /** A turn completed, so the model the agent runs now works. */
  noteProgress(agentId: string): void {
    this.inPlaceStreak.delete(agentId);
    this.awaitingTurn.delete(agentId);
    // A chat that cycles models in place outlives its limits; let it fail over again later.
    this.exhaustedChains.delete(agentId);
  }

  /** The target of an in-place switch whose first turn has not been judged yet; read once. */
  takeAwaitingTurn(agentId: string): InPlaceTarget | null {
    const target = this.awaitingTurn.get(agentId) ?? null;
    this.awaitingTurn.delete(agentId);
    return target;
  }

  /** Returns false when /compact was already requested and usage has not dropped since. */
  requestCompact(agentId: string): boolean {
    if (this.compactRequested.has(agentId)) {
      return false;
    }
    this.compactRequested.add(agentId);
    return true;
  }

  clearCompactRequest(agentId: string): void {
    this.compactRequested.delete(agentId);
  }

  recordFailover(): void {
    this.failoverTimes.push(this.now());
  }

  recentFailovers(): number {
    const cutoff = this.now() - GLOBAL_WINDOW_MS;
    this.failoverTimes = this.failoverTimes.filter((time) => time > cutoff);
    return this.failoverTimes.length;
  }

  /** Mark a chain as exhausted so auto-failover stops retrying it. */
  markChainExhausted(chainId: string): void {
    this.exhaustedChains.add(chainId);
  }

  isChainExhausted(chainId: string): boolean {
    return this.exhaustedChains.has(chainId);
  }

  /** Clear exhausted state and handled set — called when settings change. */
  clearExhaustedChains(): void {
    this.exhaustedChains.clear();
  }

  clearHandled(): void {
    this.handled.clear();
  }
}

