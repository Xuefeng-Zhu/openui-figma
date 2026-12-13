import type { McpClientLike } from "@openuidev/lang-core";
import type { ToolProviderInput } from "@openuidev/lang-core/runtime";

function workspaceName(name: unknown) {
  if (typeof name !== "string" || !name.trim()) throw new Error("Enter a workspace name before saving.");
  return name.trim();
}

function isMcpClient(provider: NonNullable<ToolProviderInput>): provider is McpClientLike {
  return typeof provider.callTool === "function";
}

export function withLocalTools(provider?: ToolProviderInput): NonNullable<ToolProviderInput> {
  // Keep the offline example's saved copy local to this provider.
  let preferences = { name: "", cadence: "", subscriptions: { summary: false, releases: false } };
  const localTools: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = {
    async validate_workspace_name({ name }) {
      return { name: workspaceName(name) };
    },
    async save_workspace_preferences({ name, cadence, subscriptions }) {
      if (typeof cadence !== "string" || !subscriptions || typeof subscriptions !== "object") {
        throw new Error("Choose a delivery cadence and report options.");
      }
      const { summary, releases } = subscriptions as Record<string, unknown>;
      preferences = {
        name: workspaceName(name), cadence,
        subscriptions: { summary: summary === true, releases: releases === true },
      };
      return { saved: true };
    },
    async get_workspace_preferences() {
      return preferences;
    },
  };
  if (provider && isMcpClient(provider)) {
    return {
      async callTool(params, options) {
        if (Object.prototype.hasOwnProperty.call(localTools, params.name)) {
          return { content: [], structuredContent: await localTools[params.name](params.arguments ?? {}) };
        }
        return provider.callTool(params, options);
      },
    };
  }
  return Object.assign(Object.create(null), localTools, provider);
}

// The manager may start a dependent read or a queued refresh as an earlier
// request settles. Gate actual provider calls, including MCP calls, until the
// edit finishes and the active set of queries is known.
export function deferredProvider(
  provider: NonNullable<ToolProviderInput>,
  ready: (name: string, args: Record<string, unknown>) => Promise<boolean>,
): NonNullable<ToolProviderInput> {
  if (isMcpClient(provider)) {
    return {
      async callTool(params, options) {
        if (!await ready(params.name, params.arguments ?? {})) return { content: [] };
        return provider.callTool(params, options);
      },
    };
  }
  const deferred: Record<string, (args: Record<string, unknown>) => Promise<unknown>> = Object.create(null);
  for (const [name, call] of Object.entries(provider)) {
    deferred[name] = async args => await ready(name, args) ? call(args) : null;
  }
  return deferred;
}
