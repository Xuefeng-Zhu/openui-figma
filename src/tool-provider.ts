import type { McpClientLike } from "@openuidev/lang-core";
import type { ToolProviderInput } from "@openuidev/lang-core/runtime";

const localTools = {
  async validate_workspace_name({ name }: Record<string, unknown>) {
    if (typeof name !== "string" || !name.trim()) throw new Error("Enter a workspace name before saving.");
    return { name: name.trim() };
  },
};

function isMcpClient(provider: NonNullable<ToolProviderInput>): provider is McpClientLike {
  return typeof provider.callTool === "function";
}

export function withLocalTools(provider?: ToolProviderInput): NonNullable<ToolProviderInput> {
  if (provider && isMcpClient(provider)) {
    return {
      async callTool(params, options) {
        if (params.name === "validate_workspace_name") {
          return { content: [], structuredContent: await localTools.validate_workspace_name(params.arguments ?? {}) };
        }
        return provider.callTool(params, options);
      },
    };
  }
  return Object.assign(Object.create(null), localTools, provider);
}
