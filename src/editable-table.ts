import type { ElementNode } from "@openuidev/lang-core";
import type { RendererView } from "@openuidev/lang-core/runtime";
import type { FieldValue, PanelField } from "./protocol";
import { list, record, text } from "./renderer/values";
import type { Activation } from "./renderer/view";

type CellValue = string | number;
type CellType = "text" | "number" | "date" | "select" | "url";

interface Column {
  key: string;
  header: string;
  type: CellType;
  width: unknown;
  options?: PanelField["options"];
}

function cellType(value: unknown): CellType {
  if (value === "date-single") return "date";
  if (value === "number" || value === "select" || value === "url") return value;
  return "text";
}

export function tableColumns(data: unknown): Column[] {
  return list(data).map((value) => {
    const { type, key, header, width, options } = record(value);
    const name = text(key, "default");
    const column: Column = { key: name, header: text(header) || name, type: cellType(type), width };
    if (column.type === "select") {
      column.options = [];
      for (const option of list(options)) {
        const { value, label } = record(option);
        if (typeof value === "string" && typeof label === "string") column.options.push({ value, label });
      }
    }
    return column;
  });
}

export function tableRows(data: unknown) {
  const rows: { id: string; values: CellValue[] }[] = [];
  for (const row of list(data)) {
    const { id, values } = record(row);
    if (typeof id === "string") rows.push({
      id, values: list(values).map((value) => typeof value === "number" ? value : text(value)),
    });
  }
  return rows;
}

export const tableCellKey = (row: string, column: string) => JSON.stringify([row, column]);

export function tableCellText(column: Column, value: CellValue | undefined): string {
  if (column.type === "date") return text(value).slice(0, 10);
  return column.options?.find((option) => option.value === value)?.label ?? text(value);
}

function editedValue(column: Column, value: FieldValue): CellValue | undefined {
  if (typeof value !== "string") return;
  if (column.type === "number") {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  if (column.type === "date") {
    if (value === "") return "";
    const date = new Date(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().startsWith(value)) {
      return date.toISOString();
    }
    return;
  }
  if (column.type !== "select" || column.options?.some((option) => option.value === value)) return value;
}

export interface TableDraft {
  selected?: string;
  savedColumns?: string[];
  changes: Map<string, CellValue>;
}

export interface TableControls {
  selected?: string;
  selectCell: (key: string) => void;
  pending?: { count: number; save: Activation; reset: Activation };
}

export function prepareTable(props: ElementNode["props"], name: string, path: string, view: RendererView, draft: TableDraft) {
  const columns = tableColumns(props.columns);
  const source = tableRows(props.data);
  const saved = view.getFieldValue(name, name);
  const baseline = Array.isArray(saved) ? tableRows(saved) : source;
  const sourceRows = new Map(source.map((row) => [row.id, row.values]));
  const savedIndices = draft.savedColumns && new Map(draft.savedColumns.map((key, index) => [key, index]));
  let editor: { field: PanelField; edit: (value: FieldValue) => void } | undefined;
  const changedCells = new Set<string>();
  const data = baseline.map(({ id, values }) => ({
    id,
    values: columns.map((column, index) => {
      const key = tableCellKey(id, column.key);
      const savedIndex = savedIndices ? savedIndices.get(column.key) : index;
      const previous = (savedIndex === undefined ? sourceRows.get(id)?.[index] : values[savedIndex]) ?? "";
      const value = draft.changes.get(key) ?? previous;
      if (value !== previous) changedCells.add(key);
      if (draft.selected === key) {
        editor = {
          field: {
            id: JSON.stringify([path, key]), label: `${name || "Table"} · ${id} · ${column.header}`,
            type: column.type, value: column.type === "date" ? tableCellText(column, value) : text(value),
            options: column.options,
          },
          edit(next) {
            const edited = editedValue(column, next);
            if (edited === undefined) return;
            if (edited === previous) draft.changes.delete(key);
            else draft.changes.set(key, edited);
          },
        };
      }
      return value;
    }),
  }));
  for (const key of draft.changes.keys()) {
    if (!changedCells.has(key)) draft.changes.delete(key);
  }
  if (!editor) draft.selected = undefined;

  const controls: TableControls = {
    selected: draft.selected,
    selectCell(key) { draft.selected = key; },
    pending: changedCells.size ? {
      count: changedCells.size,
      reset() { draft.changes.clear(); },
      save() {
        draft.savedColumns = columns.map(({ key }) => key);
        draft.changes.clear();
        view.setFieldValue(name, "EditableTable", name, data);
        return view.triggerAction("Save Changes", name);
      },
    } : undefined,
  };
  return { data, editor, controls };
}
