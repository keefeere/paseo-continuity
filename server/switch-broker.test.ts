import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SwitchRequest } from "../shared/contracts";
import { SwitchBroker } from "./switch-broker";

const input = { agentId: "agent-1", provider: "pi", model: "b/two" };

/** An app that records the requests it receives. */
function app(broker: SwitchBroker) {
  const received: SwitchRequest[] = [];
  const leave = broker.subscribe(async (event) => {
    received.push(event);
  });
  return { received, leave };
}

describe("SwitchBroker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fails at once when no app is connected", async () => {
    const broker = new SwitchBroker();
    const outcome = await broker.request(input, 1000);
    expect(outcome.ok).toBe(false);
  });

  it("sends the request to every app and settles on the first success", async () => {
    const broker = new SwitchBroker();
    const first = app(broker);
    const second = app(broker);
    const pending = broker.request(input, 1000);
    expect(first.received).toHaveLength(1);
    expect(second.received).toHaveLength(1);
    const { requestId } = first.received[0]!;
    expect(first.received[0]).toMatchObject(input);
    expect(broker.report(requestId, false, "this app does not know the agent")).toBe(true);
    expect(broker.report(requestId, true, null)).toBe(true);
    expect(await pending).toEqual({ ok: true });
    // A late answer from another app is ignored.
    expect(broker.report(requestId, false, "late")).toBe(false);
  });

  it("fails with every app's reason once all apps refused", async () => {
    const broker = new SwitchBroker();
    const first = app(broker);
    app(broker);
    const pending = broker.request(input, 1000);
    const { requestId } = first.received[0]!;
    broker.report(requestId, false, "model refused");
    broker.report(requestId, false, "unknown agent");
    expect(await pending).toEqual({ ok: false, error: "model refused; unknown agent" });
  });

  it("times out when no app answers", async () => {
    const broker = new SwitchBroker();
    app(broker);
    const pending = broker.request(input, 1000);
    await vi.advanceTimersByTimeAsync(1001);
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
  });

  it("counts a failed delivery as that app's refusal", async () => {
    const broker = new SwitchBroker();
    broker.subscribe(async () => {
      throw new Error("socket closed");
    });
    expect(await broker.request(input, 1000)).toEqual({ ok: false, error: "socket closed" });
  });

  it("stops sending to an app that left and fails open requests on dispose", async () => {
    const broker = new SwitchBroker();
    const gone = app(broker);
    gone.leave();
    expect(broker.subscriberCount).toBe(0);
    const stays = app(broker);
    const pending = broker.request(input, 1000);
    expect(gone.received).toHaveLength(0);
    expect(stays.received).toHaveLength(1);
    broker.dispose();
    expect((await pending).ok).toBe(false);
  });

  it("gives each request its own ID", async () => {
    const broker = new SwitchBroker();
    const only = app(broker);
    void broker.request(input, 1000);
    void broker.request(input, 1000);
    expect(only.received[0]!.requestId).not.toBe(only.received[1]!.requestId);
    broker.dispose();
  });
});
