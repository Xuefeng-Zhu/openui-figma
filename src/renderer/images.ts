import type { FigmaAPI, NativeRectangle } from "../figma-api";
import { solid } from "./view";

const placeholderPng = new Uint8Array([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
  0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137,
  0, 0, 0, 11, 73, 68, 65, 84, 120, 156, 99, 96, 0, 2, 0, 0, 5, 0, 1, 122, 94, 171, 63,
  0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
]);

interface ImageLoad {
  hash?: string;
  waiting?: Set<NativeRectangle>;
}

export class ImageFills {
  private readonly sources = new Map<string, ImageLoad>();
  private placeholderHash?: string;

  constructor(private readonly api: FigmaAPI, private readonly request?: (source: string) => void) {}

  paint(node: NativeRectangle, { src, alt }: { src: string; alt: string }, fill?: RGB) {
    node.setPluginData("imageSource", src);
    node.setPluginData("imageAlt", alt);
    const hash = this.sources.get(src)?.hash ?? (this.placeholderHash ??= this.api.createImage(placeholderPng).hash);
    node.fills = [...(fill ? [solid(fill)] : []), {
      type: "IMAGE", imageHash: hash, scaleMode: "FILL",
    }];
  }

  load(node: NativeRectangle, source: string) {
    if (!source || !this.request) return;
    const image = this.sources.get(source);
    if (image) {
      image.waiting?.add(node);
      return;
    }
    this.sources.set(source, { waiting: new Set([node]) });
    this.request(source);
  }

  receive(source: string, bytes: Uint8Array | null) {
    const image = this.sources.get(source);
    if (!image?.waiting) return;
    const { waiting } = image;
    image.waiting = undefined;
    if (!bytes?.length) return;
    let hash: string;
    try {
      hash = this.api.createImage(bytes).hash;
    } catch {
      // Figma rejects unsupported and malformed image data. Keep the placeholder.
      return;
    }
    image.hash = hash;
    for (const node of waiting) {
      if (node.removed || node.getPluginData("imageSource") !== source) continue;
      const { fills } = node;
      if (!Array.isArray(fills)) continue;
      node.fills = fills.map((paint: Paint) => paint.type === "IMAGE" && paint.imageHash === this.placeholderHash
        ? { ...paint, imageHash: hash } : paint);
    }
  }
}
