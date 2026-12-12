import type { ElementNode } from "@openuidev/lang-core";
import { ellipse, frame, label, rect, vector, type Palette, type View } from "./view";
import { clamp, elements, list, number, text } from "./values";

type XY = readonly [number, number];
interface Dataset {
  name: string;
  values: (number | null)[];
}

const WIDTH = 312;
const TAU = Math.PI * 2;
const xy = (x: number, y: number): XY => [x, y];
const colorFor = ({ chart }: Palette, index: number) => chart[index % chart.length];
const round = (value: number) => Math.round(value * 1000) / 1000;

function path(key: string, points: XY[], stroke?: RGB, fill?: RGB, closed = false, curve?: { smooth: boolean; baseline?: number }) {
  let left = points[0][0];
  const baseline = curve?.baseline;
  let top = Math.min(points[0][1], baseline ?? Infinity);
  for (const [x, y] of points) {
    left = Math.min(left, x);
    top = Math.min(top, y);
  }
  const point = (x: number, y: number) => `${round(x - left)} ${round(y - top)}`;
  const slopes = curve?.smooth && points.length > 2 ? monotoneSlopes(points) : undefined;
  let data = `M ${point(...points[0])}`;
  for (let i = 1; i < points.length; i++) {
    const [x, y] = points[i];
    if (slopes) {
      const [previousX, previousY] = points[i - 1];
      const offset = (x - previousX) / 3;
      data += ` C ${point(previousX + offset, previousY + offset * slopes[i - 1])} ${point(x - offset, y - offset * slopes[i])} ${point(x, y)}`;
    } else {
      data += ` L ${point(x, y)}`;
    }
  }
  if (baseline !== undefined) data += ` L ${point(points[points.length - 1][0], baseline)} L ${point(points[0][0], baseline)}`;
  return { ...vector(key, closed ? `${data} Z` : data, stroke, fill), position: { x: left, y: top } };
}

// Steffen's monotone tangents for the evenly spaced samples in a connected series.
function monotoneSlopes(points: XY[]): number[] {
  const segments = points.slice(1).map(([x, y], i) => (y - points[i][1]) / (x - points[i][0]));
  const interior = segments.slice(1).map((right, i) => {
    const left = segments[i];
    if (Math.sign(left) !== Math.sign(right)) return 0;
    return Math.sign(left) * Math.min(2 * Math.abs(left), 2 * Math.abs(right), Math.abs((left + right) / 2));
  });
  return [
    (3 * segments[0] - interior[0]) / 2,
    ...interior,
    (3 * segments[segments.length - 1] - interior[interior.length - 1]) / 2,
  ];
}

function normalize<T extends number | null>(rows: T[][]): (number | T)[][] {
  let scale = 0;
  for (const values of rows) {
    for (const value of values) scale = Math.max(scale, Math.abs(value ?? 0));
  }
  // Scaling before summing stacks or subtracting bounds prevents overflow.
  return rows.map((values) => values.map((value) => value === null ? value : value / (scale || 1)));
}

function data(value: unknown): Dataset[] {
  const series = elements(value);
  const rows = normalize(series.map(({ props }) =>
    list(props.values).map((value) => typeof value === "number" && Number.isFinite(value) ? value : null),
  ));
  return series.map(({ props }, i) => ({ name: text(props.category), values: rows[i] }));
}

function extent(rows: (number | null)[][], stacked: boolean): [number, number] {
  let low = 0;
  let high = 0;
  for (const row of rows) {
    let negative = 0;
    let positive = 0;
    for (const value of row) {
      if (value == null) continue;
      if (stacked) {
        if (value < 0) negative += value;
        else positive += value;
      } else {
        low = Math.min(low, value);
        high = Math.max(high, value);
      }
    }
    low = Math.min(low, negative);
    high = Math.max(high, positive);
  }
  return [low, high === low ? low + 1 : high];
}

function bars(rows: (number | null)[][], height: number, stacked: boolean, horizontal: boolean, palette: Palette): View[] {
  const [low, high] = extent(rows, stacked);
  const length = horizontal ? WIDTH : height;
  const scale = (value: number) => (value - low) / (high - low) * length;
  const span = (horizontal ? height : WIDTH) / Math.max(1, rows.length);
  const axis = horizontal
    ? rect("Zero axis", 1, height, palette.border, 0, clamp(scale(0), 0, WIDTH - 1), 0)
    : rect("Zero axis", WIDTH, 1, palette.border, 0, 0, clamp(height - scale(0), 0, height - 1));
  const marks: View[] = [axis];
  rows.forEach((values, row) => {
    let positive = 0;
    let negative = 0;
    const count = stacked ? 1 : Math.max(1, values.length);
    const step = span * 0.8 / count;
    values.forEach((value, series) => {
      if (!value) return;
      const from = stacked ? (value < 0 ? negative : positive) : 0;
      const to = from + value;
      if (stacked) {
        if (value < 0) negative = to;
        else positive = to;
      }
      const a = scale(from);
      const b = scale(to);
      const magnitude = Math.max(0.1, Math.abs(a - b));
      const offset = (row + 0.1) * span + (stacked ? 0 : series * step);
      const key = `Bar ${row + 1}.${series + 1}`;
      const thickness = Math.max(0.1, step - (stacked ? 0 : 2));
      marks.push(horizontal
        ? rect(key, magnitude, thickness, colorFor(palette, series), 1.5, Math.min(a, b), offset)
        : rect(key, thickness, magnitude, colorFor(palette, series), 1.5, offset, height - Math.max(a, b)));
    });
  });
  return marks;
}

function connected(series: Dataset[], count: number, height: number, area: boolean, variant: unknown, palette: Palette): View[] {
  const [low, high] = extent(series.map((item) => item.values), false);
  const y = (value: number) => height - (value - low) / (high - low) * height;
  const baseline = y(0);
  const smooth = variant !== "linear" && variant !== "step";
  const marks: View[] = [rect("Zero axis", WIDTH, 1, palette.border, 0, 0, clamp(baseline, 0, height - 1))];
  series.forEach((dataset, seriesIndex) => {
    let run: XY[] = [];
    let start = 0;
    const color = colorFor(palette, seriesIndex);
    function draw() {
      if (!run.length) return;
      const key = `Series ${seriesIndex + 1} segment ${start + 1}`;
      if (run.length === 1) {
        marks.push(ellipse(key, 6, 6, color, run[0][0] - 3, run[0][1] - 3));
      } else {
        if (area && run.some((point) => point[1] !== baseline)) {
          marks.push({ ...path(`${key} area`, run, undefined, color, true, { smooth, baseline }), opacity: 0.2 });
        }
        marks.push(path(key, run, color, undefined, false, { smooth }));
      }
      run = [];
    }
    for (let i = 0; i < count; i++) {
      const value = dataset.values[i];
      if (value == null) {
        draw();
        continue;
      }
      const x = count === 1 ? WIDTH / 2 : i / (count - 1) * WIDTH;
      if (!run.length) start = i;
      else if (variant === "step") run.push(xy(x, run[run.length - 1][1]));
      run.push(xy(x, y(value)));
    }
    draw();
  });
  return marks;
}

function radar(series: Dataset[], count: number, height: number, palette: Palette): View[] {
  if (count < 3) return connected(series, count, height, false, "linear", palette);
  const [low, high] = extent(series.map((item) => item.values), false);
  const radius = Math.min(WIDTH, height) / 2 - 5;
  function at(i: number, ratio: number): XY {
    const angle = i / count * TAU - Math.PI / 2;
    return [WIDTH / 2 + radius * ratio * Math.cos(angle), height / 2 + radius * ratio * Math.sin(angle)];
  }
  const polygon = (ratio: number) => Array.from({ length: count }, (_, i) => at(i, ratio));
  const marks: View[] = [0.33, 0.66, 1].map((ratio) => path(`Grid ${ratio}`, polygon(ratio), palette.border, undefined, true));
  series.forEach(({ values }, i) => {
    if (!values.some((value) => value != null)) return;
    const points = Array.from({ length: count }, (_, j) => at(j, ((values[j] ?? 0) - low) / (high - low)));
    if (!points.some(([x, y]) => x !== points[0][0] || y !== points[0][1])) {
      marks.push(ellipse(`Series ${i + 1}`, 5, 5, colorFor(palette, i), points[0][0] - 2.5, points[0][1] - 2.5));
    } else {
      marks.push({ ...path(`Series ${i + 1} area`, points, undefined, colorFor(palette, i), true), opacity: 0.18 });
      marks.push(path(`Series ${i + 1}`, points, colorFor(palette, i), undefined, true));
    }
  });
  return marks;
}

function scatter(datasets: ElementNode[], height: number, palette: Palette): View[] {
  const points = datasets.map((dataset) => elements(dataset.props.points));
  const xs = normalize(points.map((set) => set.map((point) => number(point.props.x))));
  const ys = normalize(points.map((set) => set.map((point) => number(point.props.y))));
  const [minX, maxX] = extent(xs, false);
  const [minY, maxY] = extent(ys, false);
  return points.reduce<View[]>((marks, set, series) => {
    set.forEach((point, i) => {
      const x = (xs[series][i] - minX) / (maxX - minX) * WIDTH;
      const y = height - (ys[series][i] - minY) / (maxY - minY) * height;
      const size = clamp(number(point.props.z, 6), 4, 16);
      marks.push(ellipse(`Point ${series + 1}.${i + 1}`, size, size, colorFor(palette, series), x - size / 2, y - size / 2));
    });
    return marks;
  }, []);
}

function proportions(values: number[], kind: string, donut: boolean, semi: boolean, height: number, palette: Palette): View[] {
  const max = values.reduce((highest, value) => Math.max(highest, value), 0);
  if (!max) return [];
  const total = values.reduce((sum, value) => sum + value / max, 0);
  let offset = 0;
  return values.reduce<View[]>((marks, value, index) => {
    if (value <= 0) return marks;
    const fraction = value / max / total;
    const color = colorFor(palette, index);
    if (kind === "SingleStackedBarChart") {
      const width = fraction * WIDTH;
      marks.push(rect(`Segment ${index + 1}`, Math.max(0.1, width), height, color, 0, offset, 0));
      offset += width;
    } else if (kind === "RadialChart") {
      const thickness = Math.min(12, (height / 2 - 3) / values.length);
      const diameter = height - 2 * index * thickness;
      marks.push(ellipse(`Ring ${index + 1}`, diameter, diameter, color, (WIDTH - diameter) / 2, (height - diameter) / 2, {
        startingAngle: -Math.PI / 2,
        endingAngle: -Math.PI / 2 + TAU * (value / max),
        innerRadius: Math.max(0, 1 - 2 * (thickness - Math.min(2, thickness / 3)) / diameter),
      }));
    } else {
      const angle = semi ? Math.PI : TAU;
      const start = semi ? Math.PI : -Math.PI / 2;
      const diameter = semi ? Math.min(WIDTH, height * 2) : height;
      const end = Math.min(1, offset + fraction);
      marks.push(ellipse(`Slice ${index + 1}`, diameter, diameter, color, (WIDTH - diameter) / 2, 0, {
        startingAngle: start + angle * offset,
        endingAngle: start + angle * end,
        innerRadius: donut ? 0.58 : 0,
      }));
      offset = end;
    }
    return marks;
  }, []);
}

export function chartView(element: ElementNode, palette: Palette, seriesLayers: View[]): View[] {
  const { typeName: kind, props } = element;
  const categories = list(props.labels).map((item) => text(item));
  const datasets = elements(props.datasets);
  const series = data(props.series);
  const values = list(props.values).map((value) => Math.max(0, number(value)));
  const isProportional = kind === "PieChart" || kind === "RadialChart" || kind === "SingleStackedBarChart";
  const semi = kind === "PieChart" && props.appearance === "semiCircular";
  const count = series.reduce((length, item) => Math.max(length, item.values.length), categories.length);
  const horizontal = kind === "HorizontalBarChart";
  const height = kind === "SingleStackedBarChart" ? 18 : semi ? 96 :
    horizontal ? clamp(count * 24, 88, 260) : clamp(number(props.height, 156), 72, 400);

  let marks: View[];
  if (kind === "BarChart" || horizontal) {
    const rows = Array.from({ length: count }, (_, index) => series.map((item) => item.values[index] ?? null));
    marks = bars(rows, height, props.variant === "stacked", horizontal, palette);
  } else if (kind === "ScatterChart") {
    marks = scatter(datasets, height, palette);
  } else if (kind === "RadarChart") {
    marks = radar(series, count, height, palette);
  } else if (isProportional) {
    marks = proportions(values, kind, props.variant === "donut", semi, height, palette);
  } else {
    marks = connected(series, count, height, kind === "AreaChart", props.variant, palette);
  }

  const names = isProportional ? values.map((value, i) => `${categories[i] || `Value ${i + 1}`}  ${value}`)
    : kind === "ScatterChart" ? datasets.map((item) => text(item.props.name))
    : series.map((item) => item.name);
  const legend = names.map((name, i) => frame(`Legend ${i + 1}`, [
    rect("Swatch", 9, 9, colorFor(palette, i), 3),
    label("Series label", name || `Series ${i + 1}`, palette.secondary, { size: 11 }),
  ], { layout: "row", gap: 5, align: "CENTER" }));
  const axisLabels = categories.map((item, i) => label(`Category ${i + 1}`, item, palette.secondary, {
    size: 10, ...(horizontal ? { width: 66 } : { width: Math.max(32, Math.floor(WIDTH / Math.max(1, count))), align: "CENTER" }),
  }));
  const plot = frame("Plot", marks, { layout: "free", width: WIDTH, height, clip: true, fill: palette.raised, radius: 5 });
  const labeledPlot = horizontal && axisLabels.length ? frame("Horizontal axis and plot", [
    frame("Categories", axisLabels.map((item) => frame(item.key, [item], {
      height: height / Math.max(1, count), justify: "CENTER",
    })), { gap: 0 }),
    plot,
  ], { layout: "row", gap: 7 }) : plot;
  return [
    ...(text(props.yLabel) ? [label("Y axis label", text(props.yLabel), palette.secondary, { size: 11 })] : []),
    labeledPlot,
    ...(!isProportional && !horizontal && axisLabels.length
      ? [frame("Categories", axisLabels, { layout: "row", width: WIDTH, gap: 0, wrap: true })] : []),
    ...(text(props.xLabel) ? [label("X axis label", text(props.xLabel), palette.secondary, { size: 11 })] : []),
    ...(legend.length ? [frame("Legend", legend, { layout: "row", width: WIDTH, gap: 10, wrap: true })] : []),
    ...seriesLayers,
  ];
}
