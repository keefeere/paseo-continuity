import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { ContinuitySettingsSchema } from "./settings";

export const TRANSITION_KIND = "transition";
export const TRANSITION_VERSION = 1;
/** Row ID of the card for a handoff to a new agent. An agent hands off once, so the row is reused. */
export const TRANSITION_ROW_ID = "transition";

export const FailureClassSchema = z.enum([
  "quota",
  "rate_limit",
  "overloaded",
  "manual",
  /** The turn after an in-place model switch failed because the conversation did not fit. */
  "context_overflow",
]);
export type FailureClass = z.output<typeof FailureClassSchema>;

export const TransitionStatusSchema = z.enum([
  "creating",
  "created",
  /** The model of this chat is being switched. */
  "switching",
  /** The model of this chat was switched; no new agent. */
  "switched",
  "failed",
  "exhausted",
  "halted",
]);
export type TransitionStatus = z.output<typeof TransitionStatusSchema>;

export const TransitionCardSchema = z.object({
  status: TransitionStatusSchema,
  reason: FailureClassSchema,
  evidence: z.string(),
  fromProvider: z.string(),
  /** Absent on cards written before in-place switching existed. */
  fromModel: z.string().nullable().default(null),
  toProvider: z.string().nullable(),
  toModel: z.string().nullable().default(null),
  toAgentId: z.string().nullable(),
  toTitle: z.string().nullable(),
  detail: z.string().nullable(),
  at: z.string(),
});
export type TransitionCard = z.output<typeof TransitionCardSchema>;

export const failoverNowRpc = defineRpc({
  name: "continuity.failover-now",
  input: z.object({
    agentId: z.string().min(1),
    /** Provider to continue on; omitted picks the next ready row in the chain. */
    targetProvider: z.string().min(1).optional(),
    /** Model of the row to continue on. With the agent's own provider it switches in place. */
    targetModel: z.string().min(1).optional(),
    /** "file" writes a compacted handoff file and points the successor at it. */
    handoff: z.enum(["inline", "file"]).optional(),
  }),
  output: z.object({
    status: z.enum(["created", "switched", "failed", "exhausted", "halted", "skipped"]),
    newAgentId: z.string().nullable(),
    message: z.string(),
  }),
});

export const getSettingsRpc = defineRpc({
  name: "continuity.get-settings",
  input: z.object({}),
  output: ContinuitySettingsSchema,
});

/**
 * The daemon cannot change the model of a running agent through the plugin SDK; the app can.
 * The daemon streams a request to every connected app, and an app applies it to the agent's
 * composer and reports the result with `switchResultRpc`.
 */
export const SwitchRequestSchema = z.object({
  requestId: z.string().min(1),
  agentId: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
});
export type SwitchRequest = z.output<typeof SwitchRequestSchema>;

export const switchRequestsSubscription = defineSubscription({
  name: "continuity.switch-requests",
  input: z.object({}),
  event: SwitchRequestSchema,
});

export const switchResultRpc = defineRpc({
  name: "continuity.switch-result",
  input: z.object({
    requestId: z.string().min(1),
    ok: z.boolean(),
    error: z.string().nullable(),
  }),
  output: z.object({ accepted: z.boolean() }),
});
