import type { AgentTimelineItem } from "./protocol-types";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { FailureClass } from "../shared/contracts";
import type { ContinuitySettings } from "../shared/settings";
import { lastAssistantText, latestTurnItems } from "./timeline";

export interface Classification {
  class: Exclude<FailureClass, "manual" | "context_overflow">;
  evidence: string;
  /** Epoch milliseconds when the provider said the limit resets, if stated. */
  resetAt?: number;
}

const QUOTA = [
  /insufficient[_ ]quota/i,
  /usage limit (?:reached|exceeded)/i,
  // Codex phrases it with "has been" in the middle: "The usage limit has been reached
  // (stopReason=error, model=openai-codex/gpt-6.1-sol)". Without this the failover stays blind.
  /usage limit\b[\s\S]{0,24}\breached\b/i,
  /you(?:'|’)?ve (?:hit|reached) your (?:usage |weekly |daily |monthly |session )?limit/i,
  /out of credits/i,
  /credit balance is too low/i,
  // Also the error code "quota_exceeded", e.g. a gateway's HTTP 402 body:
  // {"error":{"message":"You have exceeded your monthly quota","code":"quota_exceeded"}}
  /quota[_ ](?:exceeded|exhausted)/i,
  /exceeded your (?:current |monthly |weekly |daily )?quota/i,
  /resource[_ ]exhausted/i,
  /usage_limit/i,
];

const RATE_LIMIT = [/\b429\b/, /rate[_ ]limit(?:ed|_error|_exceeded)?\b/i, /too many requests/i];

const OVERLOADED = [/overloaded(?:_error)?/i, /\b529\b/, /over capacity/i, /at capacity/i];

const CONTEXT_OVERFLOW = [
  /context[_ ](?:length|window|limit|size)/i,
  /maximum context/i,
  /context.{0,40}(?:too (?:long|large)|exceed|overflow)/i,
  /prompt is too long/i,
  /input is too long/i,
  /too many (?:input )?tokens/i,
  /exceeds? (?:the )?(?:maximum|max|model's)?.{0,30}tokens?/i,
  /request (?:is )?too large/i,
];

/** Final assistant text is only trusted when it is a short status line, not a discussion. */
const MAX_ASSISTANT_EVIDENCE_CHARS = 400;

/**
 * Recognizes a turn that failed because the conversation does not fit the model. Only a failed
 * turn counts: a model that merely talks about context windows is not evidence.
 */
export function detectContextOverflow(
  outcome: PluginTurnOutcome,
  timeline: readonly AgentTimelineItem[],
): string | null {
  if (outcome.kind !== "failed") {
    return null;
  }
  const evidence = [[outcome.error.code, outcome.error.message].filter(Boolean).join(": ")];
  for (const item of latestTurnItems(timeline)) {
    if (item.type === "error") {
      evidence.push(item.message);
    }
  }
  const match = evidence.find((text) => CONTEXT_OVERFLOW.some((pattern) => pattern.test(text)));
  return match === undefined ? null : compact(match, 300);
}

export function classifyTurn(
  outcome: PluginTurnOutcome,
  timeline: readonly AgentTimelineItem[],
  triggers: ContinuitySettings["triggers"],
  now: number = Date.now(),
): Classification | null {
  if (outcome.kind === "canceled") {
    return null;
  }

  const evidence: string[] = [];
  if (outcome.kind === "failed") {
    evidence.push([outcome.error.code, outcome.error.message].filter(Boolean).join(": "));
  }

  const turn = latestTurnItems(timeline);
  for (const item of turn) {
    if (item.type === "error") {
      evidence.push(item.message);
    } else if (item.type === "notification" && item.level !== "info") {
      evidence.push(item.message);
    }
  }

  const assistant = lastAssistantText(turn);
  if (assistant && assistant.length <= MAX_ASSISTANT_EVIDENCE_CHARS) {
    evidence.push(assistant);
  }

  const ordered: Array<[Classification["class"], RegExp[], boolean]> = [
    ["quota", QUOTA, triggers.quota],
    ["rate_limit", RATE_LIMIT, triggers.rateLimit],
    ["overloaded", OVERLOADED, triggers.overloaded],
  ];

  for (const text of evidence) {
    for (const [failureClass, patterns, enabled] of ordered) {
      if (!enabled || !patterns.some((pattern) => pattern.test(text))) {
        continue;
      }
      const resetAt = parseResetAt(text, now);
      return {
        class: failureClass,
        evidence: compact(text, 300),
        ...(resetAt === undefined ? {} : { resetAt }),
      };
    }
  }
  return null;
}

/** Best-effort parse of "resets at 3pm", "|1759300000", or "try again in 20 minutes". */
export function parseResetAt(text: string, now: number): number | undefined {
  const epoch = text.match(/\|(\d{10,13})\b/);
  if (epoch) {
    const value = Number(epoch[1]);
    const millis = value < 1e12 ? value * 1000 : value;
    if (millis > now) {
      return millis;
    }
  }

  const relative = text.match(
    /(?:try again|retry|resets?) in (\d+(?:\.\d+)?)\s*(s|sec|seconds?|m|min|minutes?|h|hr|hours?)\b/i,
  );
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2]!.toLowerCase();
    const factor = unit.startsWith("h") ? 3_600_000 : unit.startsWith("m") ? 60_000 : 1000;
    return now + amount * factor;
  }

  const clock = text.match(/resets?(?: at)? (\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (clock) {
    let hours = Number(clock[1]);
    const minutes = clock[2] ? Number(clock[2]) : 0;
    const meridiem = clock[3]?.toLowerCase();
    if (meridiem === "pm" && hours < 12) hours += 12;
    if (meridiem === "am" && hours === 12) hours = 0;
    if (hours > 23 || minutes > 59) {
      return undefined;
    }
    const reset = new Date(now);
    reset.setHours(hours, minutes, 0, 0);
    if (reset.getTime() <= now) {
      reset.setDate(reset.getDate() + 1);
    }
    return reset.getTime();
  }
  return undefined;
}

function compact(text: string, max: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= max ? single : single.slice(0, max - 1) + "…";
}
