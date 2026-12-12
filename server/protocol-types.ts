import type { PluginHookContext } from "@getpaseo/plugin/server";

/**
 * Re-exported from the plugin SDK surface instead of `@getpaseo/protocol`
 * and `@getpaseo/client`: those packages are devDependencies, so a Git or
 * registry install without `node_modules` fails the bundler's type-dependency
 * check. The SDK is host-provided and always matches the daemon's types.
 * (Approach from keefeere/paseo-continuity#1, adapted to the SDK where
 * `agent.turn.after` no longer carries a timeline.)
 */
export type PaseoApi = PluginHookContext["paseo"];

type TimelinePage = Awaited<
  ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>
>;

/** The hook payload carries no history; items come from `timeline.refetch()`. */
export type AgentTimelineItem = TimelinePage["entries"][number]["item"];

export type ToolCallDetail = Extract<AgentTimelineItem, { type: "tool_call" }>["detail"];
