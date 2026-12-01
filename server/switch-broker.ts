import type { SwitchRequest } from "../shared/contracts";

export type SwitchOutcome = { ok: true } | { ok: false; error: string };

type Push = (event: SwitchRequest) => Promise<void>;

interface Pending {
  /** Apps the request was sent to that have not answered yet. */
  waiting: number;
  errors: string[];
  settle: (outcome: SwitchOutcome) => void;
}

/**
 * Carries "set this agent's model" from the daemon to the connected apps and back.
 *
 * The plugin SDK changes a running agent's model only through the app's composer API, so the
 * daemon streams the request to every subscribed app. The first app that applies it settles the
 * request. It fails when no app is connected, when every app refuses, or on timeout.
 */
export class SwitchBroker {
  private readonly subscribers = new Set<Push>();
  private readonly pending = new Map<string, Pending>();
  private counter = 0;

  subscribe(push: Push): () => void {
    this.subscribers.add(push);
    return () => {
      this.subscribers.delete(push);
    };
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  request(
    input: Omit<SwitchRequest, "requestId">,
    timeoutMs: number,
  ): Promise<SwitchOutcome> {
    const subscribers = [...this.subscribers];
    if (subscribers.length === 0) {
      return Promise.resolve({
        ok: false,
        error: "no Paseo app is connected to this host to switch the model",
      });
    }
    this.counter += 1;
    const requestId = `${Date.now().toString(36)}-${this.counter}`;
    return new Promise<SwitchOutcome>((resolve) => {
      const timer = setTimeout(() => {
        const errors = this.pending.get(requestId)?.errors ?? [];
        settle({
          ok: false,
          error: errors.length > 0 ? errors.join("; ") : "no Paseo app answered in time",
        });
      }, timeoutMs);
      const settle = (outcome: SwitchOutcome) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        resolve(outcome);
      };
      this.pending.set(requestId, { waiting: subscribers.length, errors: [], settle });
      for (const push of subscribers) {
        push({ ...input, requestId }).catch((error: unknown) => {
          this.report(requestId, false, error instanceof Error ? error.message : String(error));
        });
      }
    });
  }

  /** Records one app's answer. Returns false when the request is unknown or already settled. */
  report(requestId: string, ok: boolean, error: string | null): boolean {
    const pending = this.pending.get(requestId);
    if (!pending) {
      return false;
    }
    if (ok) {
      pending.settle({ ok: true });
      return true;
    }
    pending.waiting -= 1;
    pending.errors.push(error ?? "the app could not switch the model");
    if (pending.waiting <= 0) {
      pending.settle({ ok: false, error: pending.errors.join("; ") });
    }
    return true;
  }

  /** Fails every open request; used when the plugin stops. */
  dispose(): void {
    for (const pending of [...this.pending.values()]) {
      pending.settle({ ok: false, error: "Paseo Continuity stopped" });
    }
    this.subscribers.clear();
  }
}
