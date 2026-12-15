import type { PluginHookContext } from "@getpaseo/plugin/server";

/**
 * Types derived from the plugin SDK surface instead of `@getpaseo/client` and
 * `@getpaseo/protocol`: those packages are devDependencies, so a Git or local
 * install without node_modules fails the bundler's type-dependency check.
 * The SDK is host-provided and always matches the daemon's types.
 */
export type PaseoApi = PluginHookContext["paseo"];

type TimelineHandle = ReturnType<PaseoApi["agents"]["ref"]>["timeline"];

export type AgentTimelineItem = Awaited<
  ReturnType<TimelineHandle["refetch"]>
>["entries"][number]["item"];

export type ToolCallDetail = Extract<AgentTimelineItem, { type: "tool_call" }>["detail"];
