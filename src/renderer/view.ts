import type { ElementNode } from "@openuidev/lang-core";

export const statementKey = "statementId";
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
  justify?: FrameNode["primaryAxisAlignItems"];
  visible?: boolean;
}

interface Layer {
  key: string;
  name: string;
}

export type Activation = () => void | Promise<void>;

export interface FrameLayer extends Layer {
  kind: "frame";
  style: FrameStyle;
  children: View[];
  statementId?: string;
  activate?: Activation;
}

interface TextLayer extends Layer {
  kind: "text";
  text: string;
  color: RGB;
  size: number;
  bold?: boolean;
  width?: number;
  align?: TextNode["textAlignHorizontal"];
  strike?: boolean;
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

export type View = FrameLayer | TextLayer | RectLayer | EllipseLayer | VectorLayer;

export function frame(key: string, children: View[], style: FrameStyle = {}, name = key): FrameLayer {
  return { kind: "frame", key, name, style, children };
}

export function label(key: string, text: string, color: RGB, options: Partial<Omit<TextLayer, keyof Layer | "kind" | "text" | "color">> = {}): TextLayer {
  return { kind: "text", key, name: key, text, color, size: 14, ...options };
}

export function rect(key: string, width: number, height: number, fill: RGB, radius = 0, x?: number, y?: number): RectLayer {
  return { kind: "rect", key, name: key, fill, radius, geometry: { x, y, width, height } };
}

export function nativeImage(key: string, src: string, alt: string, width: number, height: number, palette: Palette): RectLayer {
  return { ...rect(key, width, height, palette.muted, 9), image: { src, alt } };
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
  return {
    ...frame(key, children, style, id ? `${type} · ${id}` : type),
    statementId: element.statementId ?? element.componentId?.split(".")[0],
  };
}
