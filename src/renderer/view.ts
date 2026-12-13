import type { ElementNode } from "@openuidev/lang-core";

export const statementKey = "statementId";
export const descriptionKey = "openuiDescription";
export type Theme = "light" | "dark";

function color(hex: string): RGB {
  const value = Number.parseInt(hex, 16);
  return { r: (value >> 16) / 255, g: ((value >> 8) & 255) / 255, b: (value & 255) / 255 };
}

function palette(colors: string[]) {
  const [canvas, surface, raised, muted, border, text, secondary, accent, onAccent, danger, success, warning] =
    colors.map(color);
  return { canvas, surface, raised, muted, border, text, secondary, accent, onAccent, danger, success, warning };
}

const themes = {
  light: palette(["eef1f6", "ffffff", "f8fafc", "e9eef5", "d7e0eb", "19263b", "536782", "3159c9", "ffffff", "b63349", "157553", "94621e"]),
  dark: palette(["111722", "1c2534", "242f41", "303e53", "3b4c64", "eef3fb", "aabdd5", "adc2ff", "18254a", "ff9aa8", "6bd4aa", "efc381"]),
};
type ColorTokens = typeof themes.light;
export type Palette = ColorTokens & { chart: readonly RGB[] };
export type ThemeTokens = Partial<Record<keyof ColorTokens, string>> & { chart?: readonly string[] };

const chartColors = ["5682ed", "1da382", "e39538", "a273e2", "da647e", "4696a8"].map(color);

export function resolvePalette(theme: Theme, { chart, ...tokens }: ThemeTokens = {}): Palette {
  function token(value: string, name: string) {
    if (!/^#[\da-f]{6}$/i.test(value)) throw new Error(`Theme token "${name}" must be a six-digit hex color.`);
    return color(value.slice(1));
  }

  const base = { ...themes[theme] };
  for (const key of Object.keys(base) as (keyof ColorTokens)[]) {
    if (tokens[key] !== undefined) base[key] = token(tokens[key], key);
  }
  return { ...base, chart: chart?.length ? chart.map((value) => token(value, "chart")) : chartColors };
}

export function solid(color: RGB): SolidPaint {
  return { type: "SOLID", color };
}

type FrameLayout = "column" | "row" | "free";

export interface FrameStyle {
  layout?: FrameLayout;
  gap?: number;
  padding?: number | [number, number];
  width?: number;
  height?: number;
  fill?: RGB;
  stroke?: RGB;
  radius?: number;
  wrap?: boolean;
  clip?: boolean;
  align?: FrameNode["counterAxisAlignItems"];
  stretchChildren?: boolean;
  justify?: FrameNode["primaryAxisAlignItems"];
  visible?: boolean;
}

interface Layer {
  key: string;
  name: string;
  description?: string;
  visible?: boolean;
}

export type Activation = () => void | Promise<void>;

export interface FrameLayer extends Layer {
  kind: "frame";
  style: FrameStyle;
  children: View[];
  statementId?: string;
  activate?: Activation;
}

export type TextSpan = { start: number; end: number } & (
  { kind: "bold" | "italic" } | { kind: "link"; url: string }
);

interface TextLayer extends Layer {
  scalarSlot?: string;
  kind: "text";
  text: string;
  color: RGB;
  size: number;
  bold?: boolean;
  width?: number;
  align?: TextNode["textAlignHorizontal"];
  strike?: boolean;
  spans?: TextSpan[];
}

interface Geometry {
  x?: number;
  y?: number;
  width: number;
  height: number;
}

interface Mark extends Layer {
  geometry?: Geometry;
  position?: { x: number; y: number };
  opacity?: number;
  fill?: RGB;
  stroke?: RGB;
  strokeWeight?: number;
}

interface RectLayer extends Mark {
  kind: "rect";
  radius?: number;
  image?: { src: string; alt: string };
}

interface EllipseLayer extends Mark {
  kind: "ellipse";
  arc?: ArcData;
}

interface VectorLayer extends Mark {
  kind: "vector";
  path: string;
}

export type PaintedLayer = FrameLayer | TextLayer | RectLayer | EllipseLayer | VectorLayer;
export type View = PaintedLayer | { kind: "retain"; key: string; visible?: boolean };

function shortText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const characters = Array.from(value.trim().replace(/\s+/g, " "));
  return characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : characters.join("");
}

function luminance({ r, g, b }: RGB): number {
  const linear = (value: number) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

export function legibleText(layer: TextLayer, background: RGB): TextLayer {
  const bg = luminance(background);
  const fg = luminance(layer.color);
  const contrast = (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  const size = Number.isFinite(layer.size) ? Math.max(12, layer.size) : 14;
  if (contrast >= 4.5) return size === layer.size ? layer : { ...layer, size };
  const channel = (bg + 0.05) / 0.05 >= 1.05 / (bg + 0.05) ? 0 : 1;
  return { ...layer, size, color: { r: channel, g: channel, b: channel } };
}

export function frame(key: string, children: View[], style: FrameStyle = {}, name = key): FrameLayer {
  return { kind: "frame", key, name, style, children };
}

export function label(key: string, text: string, color: RGB, options: Partial<Omit<TextLayer, "key" | "kind" | "text" | "color">> = {}): TextLayer {
  const excerpt = shortText(text, 56);
  const name = excerpt && excerpt !== key ? `${key} · ${excerpt}` : key;
  return { kind: "text", key, name, description: shortText(text, 180), text, color, size: 14, ...options };
}

export function rect(key: string, width: number, height: number, fill: RGB, radius = 0, x?: number, y?: number): RectLayer {
  return { kind: "rect", key, name: key, fill, radius, geometry: { x, y, width, height } };
}

export function nativeImage(key: string, src: string, alt: string, width: number, height: number, palette: Palette): RectLayer {
  return {
    ...rect(key, width, height, palette.muted, 9),
    name: alt ? `Image · ${shortText(alt, 56)}` : "Image",
    description: shortText(alt, 180),
    image: { src, alt },
  };
}

export function ellipse(key: string, width: number, height: number, fill: RGB, x?: number, y?: number, arc?: ArcData): EllipseLayer {
  return { kind: "ellipse", key, name: key, fill, geometry: { x, y, width, height }, arc };
}

export function vector(key: string, path: string, stroke?: RGB, fill?: RGB, strokeWeight = 2): VectorLayer {
  return { kind: "vector", key, name: key, path, stroke, fill, strokeWeight };
}

export function elementFrame(key: string, element: ElementNode, children: View[], style: FrameStyle): FrameLayer {
  const id = element.statementId ?? element.componentId;
  const type = element.typeName;
  const props = element.props;
  const title = [props.label, props.title, props.heading, props.alt, props.trigger, props.name, props.text]
    .map((value) => shortText(value, 56)).find(Boolean);
  const name = [type, id, title && (type === "IconButton" || type === "Button" || type.endsWith("Item")) ? title : undefined]
    .filter(Boolean).join(" · ");
  const description = [title || type, shortText(props.description ?? props.hint, 120)].filter(Boolean).join(". ");
  return {
    ...frame(key, children, style, name),
    description,
    statementId: element.statementId ?? element.componentId?.split(".")[0],
  };
}
