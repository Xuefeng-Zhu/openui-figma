import type { ElementNode } from "@openuidev/lang-core";
import type { FigmaAPI, NativeFrame, NativeNode, NativePage } from "../figma-api";
import type { FigmaLibrary } from "../figma-library";
import { componentView, type ComponentOptions } from "./components";
import { ImageFills } from "./images";
import { loadFonts, reconcile } from "./reconcile";
import type { ToolActivity } from "../protocol";
import { frame, label, resolvePalette, type Activation, type Theme, type ThemeTokens } from "./view";

export interface RenderOptions extends Pick<ComponentOptions, "actions" | "fieldErrors" | "onError" | "tables"> {
  theme?: Theme;
  tokens?: ThemeTokens;
  streaming?: boolean;
  tools?: ToolActivity[];
  retryTool?: (statement: string) => void | Promise<void>;
}

export class FigmaRenderer {
  private layers: ReturnType<typeof reconcile> = new Map();
  private activations = new Map<string, Activation>();
  private pending = Promise.resolve();

  constructor(
    private readonly api: FigmaAPI,
    private readonly page: NativePage = api.currentPage,
    private readonly library?: FigmaLibrary,
    private readonly images = new ImageFills(api),
  ) {}

  get canvas(): NativeFrame | null {
    const node = this.layers.values().next().value?.node;
    return node?.type === "FRAME" && !node.removed ? node : null;
  }

  actionFor(nodeId: string): Activation | undefined {
    return this.activations.get(nodeId);
  }

  render(root: ElementNode | null, { theme = "light", streaming = false, tokens, tools = [], retryTool, ...components }: RenderOptions = {}): Promise<NativeFrame | null> {
    const update = this.pending.then(async () => {
      if (streaming && !root) return null;
      const palette = resolvePalette(theme, { ...this.library?.getThemeTokens(theme), ...tokens });
      const children = root ? [componentView(root, root.statementId ?? root.componentId ?? "root", palette, undefined, { ...components, library: this.library })] : [];
      for (const tool of tools) {
        if (tool.status === "success") continue;
        const heading = `${tool.kind} ${tool.id}`;
        const contents = tool.status === "loading"
          ? [label("Loading", `${heading} · Loading…`, palette.secondary)]
          : [
            label("Tool error", tool.error ?? `${heading} failed`, palette.danger, { width: 300 }),
            label("Retry instructions", "Select this layer to retry", palette.text, { size: 12 }),
          ];
        children.push({
          ...frame(`tool:${tool.id}`, contents, { padding: 12, fill: palette.surface, radius: 8 },
            tool.status === "loading" ? `${heading} · Loading` : `Retry ${heading}`),
          activate: tool.status === "error" && retryTool ? () => retryTool(tool.id) : undefined,
        });
      }
      const views = children.length ? [
        {
          ...frame("canvas", children, { fill: palette.canvas, padding: 24, radius: 16 }, "OpenUI"),
          description: "Generated OpenUI canvas",
        },
      ] : [];
      if (views.length) await loadFonts(this.api, views);
      const created: NativeNode[] = [];
      const obsolete: NativeNode[] = [];
      const actions = new Map<string, Activation>();
      const undo: (() => void)[] = [];
      const update: (() => void)[] = [];
      try {
        // Allocate and style the new nodes before modifying any retained layer.
        const layers = reconcile(
          { api: this.api, images: this.images, loadImages: !streaming, actions, created, update, undo, obsolete },
          this.page, this.layers, views,
        );
        for (const apply of update) apply();
        for (const node of obsolete) node.remove();
        this.layers = layers;
        this.activations = actions;
      } catch (error) {
        for (const restore of undo.reverse()) {
          try { restore(); } catch (failure) { console.warn("Could not restore a layer", failure); }
        }
        for (const node of created.reverse()) if (!node.removed) node.remove();
        throw error;
      }
      return this.canvas;
    });
    this.pending = update.then(() => undefined, () => undefined);
    return update;
  }
}
