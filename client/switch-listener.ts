import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  switchRequestsSubscription,
  switchResultRpc,
  type SwitchRequest,
} from "../shared/contracts";
import { providerIdOf } from "../shared/labels";

const COMPOSER_WAIT_MS = 5_000;
const COMPOSER_POLL_MS = 250;

/**
 * Applies the daemon's "switch this agent's model" requests in this app.
 *
 * The daemon cannot change a running agent's model through the plugin SDK, so it asks the
 * connected apps. Several apps may apply the same request; setting the same model twice is
 * harmless, and the daemon keeps the first answer.
 */
export function startSwitchListener(client: PluginClientContext): () => void {
  const apply = async (request: SwitchRequest) => {
    let error: string | null = null;
    try {
      const composer = await findComposer(client, request.agentId);
      if (!composer) {
        throw new Error("this app does not know the agent");
      }
      const provider = composer.agent.provider;
      if (provider && providerIdOf(provider) !== providerIdOf(request.provider)) {
        throw new Error(`the agent runs ${provider}, not ${request.provider}`);
      }
      await composer.setModel(request.model);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    try {
      await client.rpc(switchResultRpc, { requestId: request.requestId, ok: error === null, error });
    } catch (cause) {
      console.error("[continuity] could not report the model switch", cause);
    }
  };

  const subscription = client.subscribe(switchRequestsSubscription, {}, (request) => {
    void apply(request);
  });
  subscription.ready.catch((cause: unknown) => {
    console.error("[continuity] model switch requests are unavailable", cause);
  });
  return subscription;
}

/** An app that just connected may learn about the agent a moment after the request arrives. */
async function findComposer(client: PluginClientContext, agentId: string) {
  const deadline = Date.now() + COMPOSER_WAIT_MS;
  for (;;) {
    const composer = client.composers({ agentId })[0];
    if (composer || Date.now() >= deadline) {
      return composer ?? null;
    }
    await new Promise((resolve) => setTimeout(resolve, COMPOSER_POLL_MS));
  }
}
