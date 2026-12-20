import { isElementNode, type ElementNode, type OpenUIError } from "@openuidev/lang-core";
import type { FigmaLibrary } from "../figma-library";
import type { DefaultComponent } from "../default-library";
import { tableCellKey, tableCellText, tableColumns, tableRows, type TableControls } from "../editable-table";
import { chartView } from "./charts";
import { clamp, elements, list, number, presentItems, record, sliderValues, text } from "./values";
import {
  elementFrame, ellipse, frame, label, nativeImage, rect,
  type Activation, type FrameStyle, type Palette, type TextSpan, type View,
} from "./view";

interface ItemState {
  index?: number;
  numbered?: boolean;
  selected?: boolean;
  expanded?: boolean;
  tableRow?: "heading" | number;
  legend?: boolean;
}

function childState(value: unknown, key: unknown, fallback: boolean): boolean {
  const name = text(key);
  if (Array.isArray(value)) return value.includes(name);
  if (typeof value === "string") return value === name;
  const setting = record(value)[name];
  return typeof setting === "boolean" ? setting : fallback;
}

function gap(value: unknown, fallback = 10): number {
  const values = { none: 0, xs: 4, s: 8, m: 12, l: 16, xl: 24, "2xl": 32 };
  if (typeof value === "string" && value in values) {
    return Object.entries(values).find(([name]) => name === value)?.[1] ?? fallback;
  }
  return clamp(number(value, fallback), 0, 48);
}

const textSizes: Readonly<Record<string, number>> = { xs: 11, sm: 13, md: 16, lg: 22 };
const panel = (p: Palette, fill = p.surface): FrameStyle => ({ fill, stroke: p.border, radius: 12, padding: 14, gap: 10 });
const control = (p: Palette): FrameStyle => ({ ...panel(p), width: 244, padding: [8, 11], radius: 8, gap: 7 });
const row: FrameStyle = { layout: "row", align: "CENTER" };

function layout(props: ElementNode["props"]): FrameStyle {
  const wrap = props.wrap === true && props.direction === "row";
  return {
    layout: props.direction === "row" ? "row" : "column",
    gap: gap(props.gap, 12),
    align: props.align === "center" ? "CENTER" : props.align === "end" ? "MAX" : props.align === "baseline" ? "BASELINE" : "MIN",
    stretchChildren: props.align === "stretch",
    justify: props.justify === "center" ? "CENTER" : props.justify === "end" ? "MAX" :
      ["between", "around", "evenly"].includes(text(props.justify)) ? "SPACE_BETWEEN" : "MIN",
    wrap,
    ...(wrap ? { width: 480 } : {}),
  };
}

function tone(variant: unknown, p: Palette): RGB {
  switch (variant) {
    case "error": case "danger": case "destructive": return p.danger;
    case "success": return p.success;
    case "warning": return p.warning;
    case "info": return p.accent;
    default: return p.secondary;
  }
}

function markdownInline(source: string) {
  const pattern = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*([^*]+)\*\*|\*([^*]+)\*|`([^`]+)`/g;
  const spans: TextSpan[] = [];
  let content = "";
  let cursor = 0;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const [token, link, url, bold, italic, code] = match;
    content += source.slice(cursor, match.index);
    const start = content.length;
    content += link ?? bold ?? italic ?? code;
    const end = content.length;
    if (url && /^(?:https?:\/\/[^\s/?#]+(?:[/?#]\S*)?|mailto:[^\s@]+@[^\s@]+)$/i.test(url)) {
      spans.push({ start, end, kind: "link", url });
    }
    else if (bold) spans.push({ start, end, kind: "bold" });
    else if (italic) spans.push({ start, end, kind: "italic" });
    cursor = match.index + token.length;
  }
  return { content: content + source.slice(cursor), spans };
}

function markdown(source: string, p: Palette): View[] {
  let inCode = false;
  const lines: View[] = [];
  source.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*```/.test(line)) { inCode = !inCode; return; }
    if (!line.trim()) return;
    const header = /^(#{1,6})\s+/.exec(line);
    const { content, spans } = inCode ? { content: line, spans: undefined } :
      markdownInline(line.replace(/^#{1,6}\s+/, "").replace(/^\s*[-*+] /, "• "));
    const key = `Line ${i + 1}`;
    const node = label(key, content, p.text, {
      size: header ? Math.max(15, 23 - header[1].length * 2) : 14, bold: !!header, width: 290, spans,
    });
    lines.push(inCode ? frame(key, [node], { fill: p.muted, padding: 6, radius: 4 }) : node);
  });
  return lines;
}

const icons: Readonly<Record<string, string>> = {
  check: "✓", "circle-check": "✓", close: "×", x: "×", plus: "+", minus: "−", search: "⌕",
  star: "★", heart: "♥", warning: "!", info: "i", external: "↗", "arrow-right": "→",
  "chevron-down": "⌄", "chevron-right": "›", menu: "≡", calendar: "▦", download: "↓", mail: "✉",
  settings: "⚙", home: "⌂", more: "…", "map-pin": "•",
};

export interface ComponentOptions {
  actions?: ReadonlyMap<ElementNode, Activation>;
  fieldErrors?: ReadonlyMap<ElementNode, string>;
  tables?: ReadonlyMap<ElementNode, TableControls>;
  library?: FigmaLibrary;
  onError?: (error: OpenUIError) => void;
}

function componentBuilder(
  element: ElementNode, key: string, palette: Palette, state: ItemState, options: ComponentOptions,
) {
  const { props, typeName } = element;
  function render(children: View[], style: FrameStyle = {}) {
    const error = options.fieldErrors?.get(element);
    if (error) {
      children = [...children, label("Validation error", error, palette.danger, { size: 12, width: 216 })];
      style = { ...style, stroke: palette.danger };
    }
    return { ...elementFrame(key, element, children, style), activate: options.actions?.get(element) };
  }
  function name(prop: string, fallback = "") {
    return text(props[prop], fallback);
  }
  function caption(prop: string, options: Parameters<typeof label>[3] = {}, color = palette.text) {
    const value = name(prop);
    return value ? [label(prop, value, color, options)] : [];
  }
  function slot(prop: string, details?: (child: ElementNode, index: number) => ItemState, value = props[prop]): View[] {
    const result: View[] = [];
    let textIndex = 0;
    function visit(value: unknown, path: string, inArray = false) {
      if (isElementNode(value)) {
        const id = value.statementId ?? value.componentId;
        result.push(componentView(value, JSON.stringify([prop, id ?? path]), palette, details?.(value, result.length), options));
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => visit(item, `${path}.${index}`, true));
      } else if (inArray && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) {
        // Named components can arrive before this slot while its text is still growing.
        const key = JSON.stringify([prop, "text", textIndex++]);
        result.push(label(key, String(value), palette.text, { name: "Text", scalarSlot: prop }));
      } else {
        for (const [field, child] of Object.entries(record(value))) visit(child, `${path}.${field}`);
      }
    }
    visit(value, prop);
    return result;
  }
  function image(src: unknown, alt: unknown, width = 244, height = 136, imageKey = "Image fill", showAlt = true) {
    const description = text(alt);
    return frame(imageKey, [
      nativeImage("Placeholder", text(src), description, width, height, palette),
      ...(description && showAlt ? [label("Alt text", description, palette.secondary, { width, size: 11 })] : []),
    ], { gap: 5 });
  }
  return { element, props, typeName, palette, state, render, name, caption, slot, image, tableControls: options.tables?.get(element) };
}

type UI = ReturnType<typeof componentBuilder>;
export type ComponentBuilder = (context: UI) => View;

const header = ({ render, caption, palette: p }: UI) => render([
  ...caption("title", { bold: true, size: 21, width: 290 }),
  ...caption("subtitle", { size: 13, width: 290 }, p.secondary),
], { gap: 4 });
const callout = ({ render, name, caption, props, palette: p }: UI) => {
  const tint = tone(name("variant"), p);
  return render([
    rect("Accent", 4, 34, tint, 2),
    frame("Message", [
      ...caption("title", { size: 14, bold: true, width: 250 }, tint),
      ...caption("description", { size: 13, width: 250 }),
    ], { gap: 4 }),
  ], { ...panel(p, p.raised), ...row, visible: props.visible !== false });
};

const chart: ComponentBuilder = ({ render, element, palette, slot }) => render(
  chartView(element, palette, [...slot("series", () => ({ legend: true })), ...slot("datasets", () => ({ legend: true }))]),
  { ...panel(palette), gap: 8 },
);

function cell(key: string, value: unknown, width: number, p: Palette, heading = false, striped = false, right = false, content: View[] = []) {
  return frame(key, content.length ? content : [label("Cell text", text(value, " "), heading ? p.text : p.secondary, {
    width: width - 18, size: 12, bold: heading, align: right ? "RIGHT" : "LEFT",
  })], {
    width, height: content.length ? undefined : 31, padding: [6, 9], justify: "CENTER", clip: !content.length,
    fill: heading ? p.muted : striped ? p.raised : p.surface,
  });
}

const table: ComponentBuilder = ({ render, props, slot, palette: p }) => {
  const columns = elements(props.columns);
  const rows = columns.reduce((max, col) => Math.max(max, list(col.props.data).length), 0);
  const rowStyle = { ...row, gap: 1 };
  return render([
    frame("Heading", slot("columns", () => ({ tableRow: "heading" })), rowStyle),
    ...Array.from({ length: rows }, (_, index) =>
      frame(`Row ${index + 1}`, slot("columns", () => ({ tableRow: index })), rowStyle)),
  ], { ...panel(p), gap: 1, padding: 1 });
};

const tableColumn: ComponentBuilder = ({ render, props, slot, state, palette: p }) => {
  const values = list(props.data);
  const numeric = props.type === "number";
  const width = numeric ? 94 : 138;
  const heading = cell("Heading", props.label, width, p, true, false, numeric);
  function body(index: number) {
    const value = values[index];
    const content = isElementNode(value) || Array.isArray(value) ? slot("data", undefined, value) : [];
    return cell(`Row ${index + 1}`, value, width, p, false, index % 2 === 1, numeric, content);
  }
  if (state.tableRow === "heading") return render([heading]);
  if (typeof state.tableRow === "number") return render([body(state.tableRow)]);
  return render([heading, ...values.map((_, index) => body(index))], { gap: 1 });
};

const editableTable: ComponentBuilder = ({ render, props, palette: p, tableControls }) => {
  const columns = tableColumns(props.columns);
  const rows = tableRows(props.data);
  const grid = frame("Grid", columns.map((column, i) => {
    const width = clamp(number(column.width, 124), 70, 300);
    const right = column.type === "number";
    return frame(column.key, [
      cell("Header", column.header, width, p, true, false, right),
      ...rows.map(({ id, values }, j) => {
        const key = tableCellKey(id, column.key);
        const field = cell(id, tableCellText(column, values[i]), width, p, false, j % 2 === 1, right);
        return {
          ...field, name: `${column.header} · ${id}`,
          style: tableControls?.selected === key ? { ...field.style, stroke: p.accent } : field.style,
          activate: tableControls && (() => tableControls.selectCell(key)),
        };
      }),
    ], { gap: 1 }, column.header);
  }), { ...row, align: "MIN", gap: 1 });
  const pending = tableControls?.pending;
  const controls = pending ? [frame("Table changes", [
    label("Pending edits", pending.count === 1 ? "1 change" : `${pending.count} changes`, p.secondary),
    {
      ...frame("Reset", [label("Reset", "Reset", p.text)], { padding: [6, 10], radius: 8, fill: p.raised }),
      activate: pending.reset,
    },
    {
      ...frame("Save Changes", [label("Save Changes", "Save Changes", p.onAccent)], { padding: [6, 10], radius: 8, fill: p.accent }),
      activate: pending.save,
    },
  ], { ...row, padding: 6 })] : [];
  return render([grid, ...controls], { ...panel(p), padding: 1 });
};

function button({ render, slot, caption, name, palette: p, typeName }: UI) {
  const primary = !name("variant") || name("variant") === "primary";
  const tertiary = name("variant") === "tertiary";
  const accent = name("type") === "destructive" ? p.danger : p.accent;
  const foreground = primary ? (name("type") === "destructive" ? p.canvas : p.onAccent) : accent;
  const mini = name("size") === "extra-small" || name("size") === "small";
  return render(typeName === "Button"
    ? caption("label", { bold: true, size: mini ? 12 : 14 }, foreground)
    : slot("icon"), {
    ...row, justify: "CENTER", padding: mini ? [6, 10] : [9, 15],
    gap: 6, radius: name("shape") === "circle" ? 100 : 8,
    fill: primary ? accent : tertiary ? undefined : p.surface,
    stroke: primary || tertiary ? undefined : p.border,
  });
}

function field({ render, props, name, palette: p, typeName }: UI) {
  let display = name("value");
  if (typeName === "DatePicker" && !display) {
    const date = record(props.value);
    display = [text(date.from ?? date.start), text(date.to ?? date.end)].filter(Boolean).join(" – ");
  }
  if (name("type") === "password" && display) display = "•".repeat(display.length);
  const fallback = typeName === "DatePicker" ? (props.mode === "range" ? "Start date – End date" : "Choose a date") : name("placeholder", name("name"));
  return render([
    ...(typeName === "DatePicker" ? [label("Calendar", "▦", p.accent)] : []),
    label("Value", display || fallback || " ", display ? p.text : p.secondary, { width: typeName === "DatePicker" ? 191 : 220 }),
  ], {
    ...control(p),
    ...(typeName === "TextArea" ? { height: clamp(number(props.rows, 3), 1, 12) * 19 + 14 } : {}),
    ...(typeName === "DatePicker" ? row : {}),
  });
}

function choiceGroup({ render, slot, props, palette: p, typeName }: UI) {
  const chips = typeName === "Chips";
  const options = typeName === "OptionCards";
  return render(slot("items", (item, index) => ({
    index,
    selected: childState(props.value ?? props.defaultValue, item.props.value ?? item.props.name, item.props.defaultChecked === true),
  })), chips ? { ...row, wrap: true, width: 260, gap: 6 } : options ? { gap: 8 } : { ...panel(p), padding: 10, gap: 8 });
}

function choice({ render, caption, props, typeName, palette: p, state }: UI) {
  const selected = state.selected ?? (props.defaultChecked === true);
  const fill = selected ? p.accent : p.muted;
  const indicator = typeName === "RadioItem"
    ? ellipse("Radio", 14, 14, fill)
    : typeName === "SwitchItem"
      ? frame("Switch", [ellipse("Thumb", 11, 11, selected ? p.onAccent : p.secondary)], {
        ...row, justify: selected ? "MAX" : "MIN", width: 28, height: 16, padding: 2, fill, radius: 8,
      })
      : frame("Checkbox", [label("Checkmark", selected ? "✓" : "", p.onAccent, { size: 10, bold: true })], {
        ...row, justify: "CENTER", width: 15, height: 15, fill, stroke: selected ? p.accent : p.border, radius: 4,
      });
  return render([indicator, frame("Option", [
    ...caption("label", { size: 13, bold: true }),
    ...caption("description", { size: 11, width: 170 }, p.secondary),
  ], { gap: 3 })], { ...row, gap: 8 });
}

function cardGroup({ render, slot, props }: UI) {
  const carousel = props.layout === "carousel";
  return render(slot("items"), { ...row, align: "MIN", gap: gap(props.gap), wrap: !carousel, ...(!carousel ? { width: 516 } : {}) });
}

function imageText({ render, image, props, caption, palette: p, typeName }: UI) {
  const large = typeName === "ImageTextLarge";
  const width = large ? 220 : clamp(number(props.imageSize, 42), 24, 220);
  return render([
    image(props.src, props.alt, width, large ? 112 : width),
    frame("Copy", [
      ...caption("title", { width: large ? 220 : 148, bold: props.bold !== false }),
      ...caption("subtitle", { width: large ? 220 : 148, size: 12 }, p.secondary),
    ], { gap: 4 }),
  ], large || props.layout === "vertical" ? { gap: 8 } : { ...row, align: "MIN", gap: 8 });
}

function metric({ render, caption, props, palette: p }: UI) {
  const change = record(props.trend);
  const down = change.direction === "down";
  const trend = change.value == null ? [] : [
    label("Trend", `${down ? "↓" : "↑"} ${text(change.value)}`, down ? p.danger : p.success, { size: 12, bold: true }),
  ];
  return render([
    frame("Numbers", [
      ...caption("value", { size: 21, bold: true }),
      ...caption("previousValue", { size: 13, strike: true }, p.secondary),
      ...trend,
    ], row),
    ...caption("subtext", { size: 12 }, p.secondary),
  ], { gap: 4 });
}

const builders: Record<DefaultComponent, ComponentBuilder> = {
  Stack: ({ render, slot, props }) => render(slot("children"), layout(props)),
  Card: ({ render, slot, props, palette: p }) => render(slot("children"), {
    ...(props.variant === "clear" ? {} : panel(p, props.variant === "sunk" ? p.raised : p.surface)),
    ...layout(props),
  }),
  CardHeader: header,
  InlineHeader: ({ render, caption, palette: p }) => render([
    ...caption("heading", { size: 18, bold: true, width: 290 }),
    ...caption("description", { size: 13, width: 290 }, p.secondary),
  ], { gap: 4 }),
  TextContent: ({ render, name, palette: p }) => {
    const size = name("size");
    const content = name("text");
    const rich = /(^#|\n|\*[^*\n]+\*|\*\*|\[[^\]]+\]\()/.test(content);
    return render(rich ? markdown(content, p) : [label("Text", content, p.text, {
      size: size.startsWith("small") ? 12 : size.startsWith("large") ? 18 : 14,
      bold: size.endsWith("heavy"), width: content.length > 52 ? 290 : undefined,
    })], { gap: 5 });
  },
  MarkDownRenderer: ({ render, name, palette: p }) => render(markdown(name("textMarkdown"), p),
    name("variant") === "clear" ? { gap: 5 } : panel(p, name("variant") === "sunk" ? p.raised : p.surface)),
  Callout: callout,
  TextCallout: callout,
  CodeBlock: ({ render, name, palette: p }) => render([
    label("Language", name("language", "Code").toUpperCase(), p.secondary, { size: 10, bold: true }),
    label("Code", name("codeString"), p.text, { size: 13, width: 290 }),
  ], panel(p, p.raised)),
  Image: ({ render, image, props }) => render([image(props.src, props.alt)]),
  ImageBlock: ({ render, image, props }) => render([image(props.src, props.alt, 316, 176)]),
  ImageGallery: ({ render, image, props }) => render(presentItems(props.images).map((item, i) => {
    const { src, alt, details } = record(item);
    return image(src, alt ?? details, 124, 86, `Image ${i + 1}`);
  }), { ...row, align: "MIN", width: 400, wrap: true, gap: 9 }),
  Table: table,
  Col: tableColumn,
  EditableTable: editableTable,
  BarChart: chart,
  HorizontalBarChart: chart,
  LineChart: chart,
  AreaChart: chart,
  RadarChart: chart,
  PieChart: chart,
  RadialChart: chart,
  SingleStackedBarChart: chart,
  ScatterChart: chart,
  Series: ({ render, caption, state, palette: p }) => render([
    ...caption("category", { size: 12, bold: !state.legend }, state.legend ? p.secondary : p.text),
    ...(!state.legend ? caption("values", { size: 12 }, p.secondary) : []),
  ], { ...row, visible: !state.legend }),
  Slice: ({ render, caption, palette: p }) => render([...caption("category"), ...caption("value", { bold: true }, p.accent)], row),
  ScatterSeries: ({ render, caption, slot, state }) => render([...caption("name", { bold: true }), ...slot("points")], { visible: !state.legend }),
  Point: ({ render, caption, palette: p }) => render([...caption("x"), ...caption("y"), ...caption("z", { size: 11 }, p.secondary)], row),
  Form: ({ render, props, slot, palette: p }) => render([
    ...slot("fields"), ...slot("buttons"),
    ...(props.children ? slot("children") : []),
  ], panel(p)),
  FormControl: ({ render, slot, caption, palette: p }) => render([
    ...caption("label", { size: 12, bold: true }), ...slot("input"), ...caption("hint", { size: 11, width: 244 }, p.secondary),
  ], { gap: 5 }),
  Label: ({ render, caption }) => render(caption("text", { size: 12, bold: true })),
  Input: field,
  TextArea: field,
  DatePicker: field,
  Select: ({ render, slot, props, name, palette: p }) => {
    const selected = elements(props.items).find((item) => item.props.value === props.value);
    return render([
      frame("Selection", [
        label("Value", text(selected?.props.label, name("value", name("placeholder", "Choose an option"))), selected ? p.text : p.secondary, { width: 190 }),
        label("Chevron", "⌄", p.secondary),
      ], { ...row, gap: 8 }),
      ...slot("items", (child) => ({ selected: child === selected })),
    ], control(p));
  },
  SelectItem: ({ render, caption, state, palette: p }) => render(caption("label", { size: 12 }, state.selected ? p.accent : p.text),
    { fill: state.selected ? p.muted : p.raised, width: 219, padding: [5, 7], radius: 4 }),
  Slider: ({ render, props, caption, palette: p }) => {
    const min = number(props.min);
    const max = Math.max(min, number(props.max, min + 1));
    const values = sliderValues(props.value ?? props.defaultValue, min);
    const scale = Math.max(Math.abs(min), Math.abs(max)) || 1;
    const lower = min / scale;
    const span = max / scale - lower;
    const offsets = values.map((value) =>
      span ? (clamp(value, min, max) / scale - lower) / span * 199 : 0,
    );
    const high = offsets.reduce((largest, offset) => Math.max(largest, offset), 1);
    return render([
      ...caption("label", { size: 12, bold: true }),
      frame("Track", [
        rect("Rail", 210, 4, p.muted, 2, 0, 5),
        rect("Value", high, 4, p.accent, 2, 0, 5),
        ...offsets.map((offset, i) => ellipse(`Thumb ${i + 1}`, 11, 11, p.accent, offset, 1.5)),
      ], { layout: "free", width: 210, height: 14 }),
      frame("Range", [label("Minimum", text(min), p.secondary, { size: 11 }), label("Maximum", text(max), p.secondary, { size: 11 })],
        { ...row, justify: "SPACE_BETWEEN", width: 210 }),
    ], control(p));
  },
  CheckBoxGroup: choiceGroup,
  CheckBoxItem: choice,
  RadioGroup: choiceGroup,
  RadioItem: choice,
  SwitchGroup: choiceGroup,
  SwitchItem: choice,
  ChipItem: ({ render, slot, caption, state, props, palette: p }) => render([
    ...slot("icon"), ...caption("label", { size: 12 }, props.disabled ? p.secondary : state.selected ? p.accent : p.text),
  ], { ...row, padding: [5, 8], radius: 16, gap: 4, fill: p.muted, stroke: state.selected ? p.accent : undefined }),
  Chips: choiceGroup,
  OptionCard: ({ render, slot, caption, state, props, palette: p }) => render([
    ...slot("topContent"),
    ...caption("title", { bold: true }, props.disabled ? p.secondary : p.text),
    ...caption("subtitle", { size: 12 }, p.secondary),
  ], { ...panel(p), width: 209, stroke: state.selected ? p.accent : p.border }),
  OptionCards: choiceGroup,
  Button: button,
  Buttons: ({ render, slot, props }) => render(slot("buttons"), { ...row, layout: props.direction === "column" ? "column" : "row" }),
  IconButton: button,
  Tabs: ({ render, slot, props, palette: p }) => render(slot("items", (item, index) => ({
    index,
    selected: typeof props.activeTab === "string" ? item.props.value === props.activeTab : index === 0,
  })), { ...panel(p), gap: 8 }),
  TabItem: ({ render, slot, caption, state, palette: p }) => {
    const content = slot("content").map((child) => state.selected === false ? { ...child, visible: false } : child);
    return render([
      ...caption("trigger", { bold: true }, state.selected ? p.accent : p.secondary), ...content,
    ], { ...panel(p, p.raised), padding: 9 });
  },
  Accordion: ({ render, slot, props, palette: p }) => {
    const collapsed = Array.isArray(props.collapsed) ? props.collapsed : [];
    return render(slot("items", (item) => ({ expanded: !collapsed.includes(item.props.value) })), panel(p));
  },
  AccordionItem: ({ render, slot, caption, state, palette: p }) => {
    const expanded = state.expanded !== false;
    const content = slot("content").map((child) => expanded ? child : { ...child, visible: false });
    const header = frame("Header", [label("Chevron", expanded ? "⌄" : "›", p.accent), ...caption("trigger", { bold: true })], row);
    const { activate, ...item } = render([header, ...content], { ...panel(p, p.raised), padding: 8 });
    // Only the header toggles, so selecting body text to edit it keeps the section open.
    if (activate) item.children[0] = { ...header, activate };
    return item;
  },
  Steps: ({ render, slot }) => render(slot("items", (_item, index) => ({ index }))),
  StepsItem: ({ render, caption, state, palette: p }) => render([
    frame("Number", [label("Index", text((state.index ?? 0) + 1), p.onAccent, { size: 11, bold: true })], {
      ...row, justify: "CENTER", width: 23, height: 23, fill: p.accent, radius: 12,
    }),
    frame("Copy", [...caption("title", { bold: true }), ...caption("details", { size: 12, width: 230 }, p.secondary)], { gap: 4 }),
  ], { ...row, align: "MIN" }),
  Carousel: ({ render, slot, props, palette: p }) => {
    const active = typeof props.activeSlide === "number" ? props.activeSlide : 0;
    const slides = list(props.children);
    const { activate, ...carousel } = render(slides.map((slide, i) => ({
      ...frame(`Slide ${i + 1}`, slot("children", undefined, slide), panel(p, props.variant === "sunk" ? p.raised : p.surface)),
      visible: i === active,
    })), { ...row, align: "MIN", gap: 12 });
    if (activate) {
      carousel.children.push({
        ...frame("Next slide", [label("Position", `${active + 1} / ${slides.length} ›`, p.accent)], {
          ...row, padding: [6, 10], radius: 8, fill: p.raised,
        }),
        activate,
      });
    }
    return carousel;
  },
  Separator: ({ render, props, palette: p }) => render([
    props.orientation === "vertical" ? rect("Rule", 1, 34, p.border) : rect("Rule", 244, 1, p.border),
  ]),
  TagBlock: ({ render, props, palette: p }) => render(presentItems(props.tags).map((item, i) =>
    frame(`Tag ${i + 1}`, [label("Tag", text(item), p.secondary, { size: textSizes[text(props.size)] ?? 11 })],
      { radius: 12, padding: [3, 8], fill: p.muted })),
    { ...row, gap: 5 }),
  Tag: ({ render, slot, caption, props, palette: p }) => render([
    ...slot("icon"), ...caption("text", { size: textSizes[text(props.size)] ?? 11, bold: true }, tone(props.variant, p)),
  ], { ...row, radius: 12, padding: [3, 8], fill: p.muted, gap: 4 }),
  Icon: ({ render, name, palette: p }) => {
    const icon = name("name");
    return render([label("Symbol", Object.prototype.hasOwnProperty.call(icons, icon) ? icons[icon] : "◇", p.secondary, { bold: true })],
      { justify: "CENTER", align: "CENTER" });
  },
  EntityList: ({ render, props, palette: p }) => {
    const rows = [props.header, ...list(props.rows), props.footer];
    return render(rows.map((entry, i) => {
      if (!entry) return null;
      const { left, right } = record(entry);
      const emphasis = i === 0 || i === rows.length - 1;
      return frame(`Row ${i + 1}`, [cell("Left", left, 138, p, emphasis), cell("Right", right, 138, p, emphasis, false, true)], { ...row, gap: 1 });
    }).filter((item) => item !== null), { ...panel(p), gap: 1, padding: 1 });
  },
  ListBlock: ({ render, props, slot, palette: p }) => render(slot("items", (_item, index) => ({ index, numbered: props.variant === "number" })), panel(p)),
  ListItem: ({ render, image, caption, state, props, palette: p }) => {
    const thumb = record(props.image);
    return render([
      ...(state.numbered ? [label("Number", `${(state.index ?? 0) + 1}.`, p.accent, { bold: true })] :
        thumb.src ? [image(thumb.src, thumb.alt, 34, 34, "Image fill", false)] : []),
      frame("Copy", [...caption("title", { bold: true }), ...caption("subtitle", { size: 12 }, p.secondary)], { gap: 4 }),
      ...caption("actionLabel", { size: 12, bold: true }, p.accent),
    ], row);
  },
  Text: ({ render, caption, name, palette: p }) => render([
    ...caption("value", { size: textSizes[name("size")] ?? 14 }), ...caption("subtext", { size: 12 }, p.secondary),
  ], { gap: 4 }),
  BoldText: ({ render, caption, name, palette: p }) => render([
    ...caption("value", { size: textSizes[name("size")] ?? 16, bold: true }), ...caption("subtext", { size: 12 }, p.secondary),
  ], { gap: 4 }),
  IconText: ({ render, caption, slot, props, palette: p }) => render([
    frame("Icon badge", slot("icon"), { ...row, padding: 5, fill: p.muted, radius: 8 }),
    frame("Copy", [...caption("title", { bold: props.bold !== false, width: 148 }), ...caption("subtitle", { size: 12, width: 148 }, p.secondary)], { gap: 4 }),
  ], props.layout === "vertical" ? { gap: 6 } : row),
  ImageText: imageText,
  ImageTextLarge: imageText,
  MetricIndicatorInline: metric,
  MetricIndicatorWithStrikethrough: metric,
  SnippetCardItem: ({ render, slot, palette: p }) => render([...slot("lhs"), ...slot("rhs")], { ...panel(p), ...row }),
  SnippetCardBlock: cardGroup,
  OverviewCardItem: ({ render, slot, palette: p }) => render([...slot("top"), ...slot("bottom")], { ...panel(p), width: 236 }),
  OverviewCardBlock: cardGroup,
  ContextCardItem: ({ render, slot, caption, image, props, name, palette: p }) => render([
    ...(props.bgImageSrc ? [image(props.bgImageSrc, props.bgImageAlt, 202, 96)] : []),
    ...slot("title"), ...caption("title", { size: 16, bold: true, width: 202 }),
    ...markdown(name("body"), p),
  ], { ...panel(p, props.bgColor === "gray" ? p.raised : p.surface), width: 232 }),
  ContextCardBlock: cardGroup,
  CompositeCardItem: ({ render, slot, palette: p }) => render([
    ...slot("header"), ...slot("body"), ...slot("footer"),
  ], panel(p)),
  CompositeCardBlock: cardGroup,
  VisualCardItem: ({ render, slot, image, props, palette: p }) => render([
    ...(props.bgImageSrc ? [image(props.bgImageSrc, props.bgImageAlt, 202, 112)] : []),
    ...slot("tag"), ...slot("body"),
  ], { ...panel(p), width: 232 }),
  VisualCardBlock: cardGroup,
  Modal: ({ render, slot, caption, props, palette: p }) => {
    const { activate, ...dialog } = render([
      ...caption("title", { size: 19, bold: true }), ...slot("children"),
    ], { ...panel(p), width: props.size === "lg" ? 468 : props.size === "sm" ? 284 : 360, visible: props.open === true || props.open === "true" });
    if (activate) {
      dialog.children.push({
        ...frame("Close dialog", [label("Close", "Close", p.accent)], { ...row, padding: [6, 10], radius: 8, fill: p.raised }),
        activate,
      });
    }
    return dialog;
  },
  FollowUpBlock: ({ render, slot }) => render(slot("items"), { gap: 5 }),
  FollowUpItem: ({ render, caption, palette: p }) => render([
    ...caption("text", { size: 12, bold: true }, p.accent), label("Arrow", "↗", p.accent, { size: 11 }),
  ], { ...row, fill: p.raised, stroke: p.border, radius: 16, padding: [5, 9], gap: 6 }),
};

function isDefaultComponent(name: string): name is DefaultComponent {
  return Object.prototype.hasOwnProperty.call(builders, name);
}

export function componentView(
  element: ElementNode, key: string, palette: Palette, state: ItemState = {},
  options: ComponentOptions = {},
): View {
  const { typeName, statementId, componentId } = element;
  try {
    const ui = componentBuilder(element, key, palette, state, options);
    const build = options.library?.builderFor(typeName) ?? (isDefaultComponent(typeName) ? builders[typeName] : undefined);
    if (build) return build(ui);
    const children = Object.keys(element.props).reduce<View[]>((all, prop) => all.concat(ui.slot(prop)), []);
    return ui.render(children);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    options.onError?.({
      source: "runtime", code: "render-error", component: typeName, statementId: statementId ?? componentId,
      message: `Component ${typeName} render failed: ${detail}`,
    });
    return { kind: "retain", key };
  }
}
