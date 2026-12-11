import type { FigmaAPI, NativeRectangle } from "../figma-api";
import { solid } from "./view";

const placeholderPng = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
  0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 0, 2, 0, 0, 5, 0, 1, 122, 94, 171, 63,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

export const imageIdKey = "imageId";

type ImageLoad =
  | { status: "idle" }
  | { status: "pending"; waiting: Set<NativeRectangle> }
  | { status: "finished"; hash?: string };

export class ImageFills {
  private readonly sources = new Map<string, { id: string; load: ImageLoad }>();
  private placeholderHash?: string;

  constructor(private readonly api: FigmaAPI, private readonly request?: (source: string) => void) {}

  paint(node: NativeRectangle, { src, alt }: { src: string; alt: string }, fill?: RGB) {
    const image = this.sources.get(src);
    node.setPluginData(imageIdKey, image?.id ?? "");
    node.setPluginData("imageAlt", alt.slice(0, 1024));
    const loaded = image?.load.status === "finished" ? image.load.hash : undefined;
    const hash = loaded ?? (this.placeholderHash ??= this.api.createImage(placeholderPng).hash);
    node.fills = [...(fill ? [solid(fill)] : []), {
      type: "IMAGE", imageHash: hash, scaleMode: "FILL",
    }];
  }

  load(node: NativeRectangle, source: string) {
    if (!source) return;
    let image = this.sources.get(source);
    if (!image) {
      image = { id: String(this.sources.size + 1), load: { status: "idle" } };
      this.sources.set(source, image);
    }
    if (node.getPluginData(imageIdKey) !== image.id) node.setPluginData(imageIdKey, image.id);
    if (!this.request) return;
    if (image.load.status === "pending") image.load.waiting.add(node);
    else if (image.load.status === "idle") {
      image.load = { status: "pending", waiting: new Set([node]) };
      this.request(source);
    } else if (image.load.hash) this.applyLoadedFill(node, image.load.hash);
  }

  receive(source: string, bytes: Uint8Array | null) {
    const image = this.sources.get(source);
    if (image?.load.status !== "pending") return;
    const { waiting } = image.load;
    image.load = { status: "finished" };
    if (!bytes?.length) return;
    let hash: string;
    try {
      hash = this.api.createImage(bytes).hash;
    } catch {
      // Figma rejects unsupported and malformed image data. Keep the placeholder.
      return;
    }
    image.load = { status: "finished", hash };
    for (const node of waiting) {
      if (node.removed || node.getPluginData(imageIdKey) !== image.id) continue;
      this.applyLoadedFill(node, hash);
    }
  }

  private applyLoadedFill(node: NativeRectangle, hash: string) {
    const { fills } = node;
    const isPlaceholder = (paint: Paint) => paint.type === "IMAGE" && paint.imageHash === this.placeholderHash;
    if (!Array.isArray(fills) || !fills.some(isPlaceholder)) return;
    node.fills = fills.map((paint: Paint) => isPlaceholder(paint) ? { ...paint, imageHash: hash } : paint);
  }
}
