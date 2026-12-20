import {
  isElementNode, isReactiveAssign, parseStructuredRules, resolveStateField, stripReactiveAssign, type ActionPlan, type ElementNode,
} from "@openuidev/lang-core";
import type { RendererView } from "@openuidev/lang-core/runtime";
import { prepareTable, type TableControls, type TableDraft } from "./editable-table";
import { fieldError, isSubmission } from "./form-validation";
import type { FieldValue, PanelField } from "./protocol";
import { clamp, elements, list, number, record, sliderValues, text } from "./renderer/values";
import type { Activation } from "./renderer/view";

type Edit = (value: FieldValue) => void;
type Field = ReturnType<typeof resolveStateField>;

type ChoiceGroup = { key: string; label: string; multiple?: boolean };
const groups = new Map<string, ChoiceGroup>(Object.entries({
  Select: { key: "value", label: "label" },
  RadioGroup: { key: "value", label: "label" },
  CheckBoxGroup: { key: "name", label: "label", multiple: true },
  SwitchGroup: { key: "name", label: "label", multiple: true },
  Chips: { key: "value", label: "label", multiple: true },
  OptionCards: { key: "value", label: "title", multiple: true },
}));

// Resolve defaults on each read, including after an earlier Set or Reset in
// the same action plan. Explicit false checkboxes override defaultChecked.
function controlValue(type: string, props: ElementNode["props"], value: unknown) {
  const current = value ?? props.defaultValue;
  if (type === "CheckBoxGroup" || type === "SwitchGroup") {
    const values = record(current);
    const checks: Record<string, boolean> = Object.create(null);
    for (const item of elements(props.items)) {
      const key = text(item.props.name);
      checks[key] = typeof values[key] === "boolean" ? values[key] : item.props.defaultChecked === true;
    }
    return checks;
  }
  if (type === "Slider" && Array.isArray(current)) return sliderValues(current, number(props.min));
  return current;
}

export function prepareInteractions(root: ElementNode, view: RendererView, showFieldErrors: Set<string>, drafts: Map<string, TableDraft>) {
  const actions = new Map<ElementNode, Activation>();
  const edits = new Map<string, Edit>();
  const fields: PanelField[] = [];
  const fieldErrors = new Map<ElementNode, string>();
  const bindings = new Map<string | undefined, Map<string, () => unknown>>();
  const tableNames = new Set<string>();
  // Read bindings at dispatch time so earlier Set/Reset steps are reflected.
  function payload(form?: string): Record<string, unknown> {
    const values: Record<string, unknown> = Object.create(null);
    if (!form) {
      for (const [key, value] of Object.entries(view.store.getSnapshot())) {
        if (key.startsWith("$") || tableNames.has(key)) values[key] = value;
      }
    } else if (tableNames.has(form) && !bindings.has(form)) {
      return { [form]: view.store.get(form) };
    }
    for (const [key, read] of bindings.get(form) ?? []) values[key] = read();
    return form ? { [form]: values } : values;
  }
  const invalidForms = new Map<string, string[]>();
  const dismissals = new Map<string, () => void>();
  const tables = new Map<ElementNode, TableControls>();

  function visit(value: unknown, path: string, scope?: { name: string | undefined; path: string }, caption?: string): unknown {
    if (Array.isArray(value)) return value.map((child, index) => visit(child, `${path}/${index}`, scope, caption));
    if (!isElementNode(value)) {
      if (value && typeof value === "object") {
        const entries = Object.entries(value).map(([key, child]) =>
          [key, visit(child, `${path}/${key}`, scope, caption)] as const);
        const mapped: Record<string, unknown> = Object.create(null);
        for (const [key, child] of entries) mapped[key] = child;
        return mapped;
      }
      return value;
    }
    const { typeName } = value;
    const raw = value.props;
    if (typeName === "Form") scope = { name: typeof raw.name === "string" ? raw.name : undefined, path };
    const form = scope?.name;
    if (typeName === "FormControl") caption = text(raw.label);
    const props: ElementNode["props"] = {};
    const node = { ...value, props };
    for (const [key, child] of Object.entries(raw)) {
      props[key] = key === "action" ? child : visit(stripReactiveAssign(child, view.evaluationContext),
        `${path}/${key}`, scope, key === "input" ? caption : undefined);
    }

    const action = raw.action as ActionPlan | undefined;
    if (typeName === "Button" || typeName === "IconButton" || typeName === "FollowUpItem" || Array.isArray(action?.steps)) {
      const label = text(raw.label ?? raw.title ?? raw.name ?? raw.text);
      actions.set(node, () => {
        if (scope && isSubmission(label, action)) {
          const invalid = invalidForms.get(scope.path);
          if (invalid) {
            for (const key of invalid) showFieldErrors.add(key);
            return;
          }
        }
        return view.triggerAction(label, form, action ?? undefined);
      });
    } else if (typeName === "Modal" || typeName === "Callout") {
      const key = typeName === "Modal" ? "open" : "visible";
      const binding = raw[key];
      const field = resolveStateField(key, binding, view.store, view.evaluationContext,
        (name) => view.getFieldValue(form, name),
        (name, next) => view.setFieldValue(form, undefined, name, next));
      const active = field.value === true || field.value === "true";
      if (typeName === "Modal") {
        props.open = active;
        if (active) actions.set(node, () => field.setValue(false));
      } else if (isReactiveAssign(binding)) {
        props.visible = active;
        if (active) {
          const id = JSON.stringify([path, value.statementId ?? value.componentId, binding]);
          dismissals.set(id, () => field.setValue(false));
        }
      } else {
        props.visible = true;
      }
    } else if (typeName === "EditableTable") {
      const name = text(raw.name);
      if (name) tableNames.add(name);
      const id = name || value.statementId || value.componentId || path;
      let draft = drafts.get(id);
      if (!draft) {
        draft = { changes: new Map() };
        drafts.set(id, draft);
      }
      const { data, editor, controls } = prepareTable(props, name, path, view, draft);
      props.data = data;
      tables.set(node, controls);
      if (editor) {
        fields.push(editor.field);
        edits.set(editor.field.id, editor.edit);
      }
    } else if (typeName === "Tabs") {
      const items = elements(props.items);
      const key = `Tabs/${value.statementId ?? value.componentId ?? path}`;
      const selected = view.store.get(key);
      props.activeTab = items.some((item) => item.props.value === selected) ? selected : undefined;
      for (const item of items) {
        if (typeof item.props.value === "string") {
          actions.set(item, () => view.store.set(key, item.props.value));
        }
      }
    } else if (typeName === "Accordion") {
      // Sections start expanded so every body stays reachable for editing.
      const key = `Accordion/${value.statementId ?? value.componentId ?? path}`;
      const collapsed = () => {
        const stored = view.store.get(key);
        return Array.isArray(stored) ? stored.filter((item): item is string => typeof item === "string") : [];
      };
      props.collapsed = collapsed();
      for (const item of elements(props.items)) {
        const id = item.props.value;
        if (typeof id !== "string") continue;
        actions.set(item, () => {
          const current = collapsed();
          view.store.set(key, current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]);
        });
      }
    } else if (typeName === "Carousel") {
      const key = `Carousel/${value.statementId ?? value.componentId ?? path}`;
      const count = Array.isArray(props.children) ? props.children.length : 0;
      const stored = view.store.get(key);
      const current = typeof stored === "number" && stored < count ? stored : 0;
      props.activeSlide = current;
      if (count > 1) actions.set(node, () => view.store.set(key, (current + 1) % count));
    } else if (typeof raw.name === "string" && (groups.has(typeName) ||
        ["Input", "TextArea", "DatePicker", "Slider"].includes(typeName))) {
      const name = raw.name;
      const label = caption || name;
      const stateField = resolveStateField(name, raw.value, view.store, view.evaluationContext,
        (key) => view.getFieldValue(form, key),
        (key, next) => view.setFieldValue(form, typeName.toLowerCase(), key, next));
      const key = JSON.stringify([scope?.path ?? null, name]);
      const field: Field = {
        ...stateField,
        setValue(next) {
          showFieldErrors.add(key);
          stateField.setValue(next);
        },
      };
      props.value = controlValue(typeName, props, field.value);
      const firstField = fields.length;
      function register(panel: PanelField, edit: Edit) {
        fields.push(panel);
        edits.set(panel.id, edit);
      }
      const group = groups.get(typeName);
      if (group) {
        choiceFields(group, node, path, label, field, actions, register);
      } else {
        inputFields(typeName, raw, path, label, props.value, field, register);
      }
      let entries = bindings.get(form);
      if (!entries) bindings.set(form, entries = new Map());
      const binding = raw.value;
      entries.set(name, () => ({
        componentType: typeName.toLowerCase(),
        value: controlValue(typeName, props, isReactiveAssign(binding)
          ? view.store.get(binding.target) : view.getFieldValue(form, name) ?? field.value) ?? null,
      }));
      const error = fieldError(props.value, parseStructuredRules(props.rules));
      if (error) {
        if (scope) {
          const invalid = invalidForms.get(scope.path);
          if (invalid) invalid.push(key);
          else invalidForms.set(scope.path, [key]);
        }
        if (showFieldErrors.has(key)) {
          fieldErrors.set(node, error);
          if (fields.length > firstField) fields[firstField].error = error;
        }
      } else showFieldErrors.delete(key);
    }
    return node;
  }

  return { root: visit(root, "root") as ElementNode, actions, fields, edits, fieldErrors, dismissals, tables, payload };
}

function choiceFields(
  group: ChoiceGroup, { typeName, props }: ElementNode, path: string, label: string, field: Field,
  actions: Map<ElementNode, Activation>, register: (panel: PanelField, edit: Edit) => void,
) {
  const items = elements(props.items);
  const options: { key: string; label: string; item: ElementNode }[] = [];
  for (const item of items) {
    const key = item.props[group.key];
    if (item.props.disabled !== true && typeof key === "string") {
      options.push({ key, label: text(item.props[group.label], key), item });
    }
  }
  const isList = typeName === "Chips" || typeName === "OptionCards";
  if (!group.multiple || (isList && props.type !== "multiple")) {
    register({ id: path, label, type: "select", value: text(props.value),
      options: options.map(({ key, label }) => ({ value: key, label })) },
    (next) => { if (options.some(({ key }) => key === next)) field.setValue(next); });
    for (const { key, item } of options) actions.set(item, () => field.setValue(key));
  } else {
    const selected = list(props.value);
    const checks = record(props.value);
    for (const { key, label: itemLabel, item } of options) {
      const checked = isList ? selected.includes(key) : checks[key] === true;
      const change = (next: FieldValue) => {
        if (typeof next !== "boolean") return;
        field.setValue(isList ? (next ? [...new Set([...selected, key])] : selected.filter((id) => id !== key))
          : { ...checks, [key]: next });
      };
      register({ id: `${path}/${key}`, label: `${label} · ${itemLabel}`, type: "checkbox", value: checked }, change);
      actions.set(item, () => change(!checked));
    }
  }
}

function inputFields(
  typeName: string, props: ElementNode["props"], id: string, label: string, current: unknown, field: Field,
  register: (panel: PanelField, edit: Edit) => void,
) {
  if (typeName === "Slider") {
    const min = number(props.min);
    const max = Math.max(min, number(props.max, min + 1));
    const values = sliderValues(current, min);
    values.forEach((value, index) => {
      register({ id: `${id}/${index}`, label: values.length > 1 ? `${label} ${index + 1}` : label,
        type: "number", value: String(value), min, max, step: number(props.step, 1) },
      (next) => {
        if (typeof next !== "string" || !next.trim() || !Number.isFinite(Number(next))) return;
        field.setValue(values.map((previous, at) => at === index ? clamp(Number(next), min, max) : previous));
      });
    });
    return;
  }
  if (typeName === "DatePicker") {
    if (props.mode === "range") {
      const dates = record(current);
      for (const [edge, alternate] of [["from", "start"], ["to", "end"]]) {
        register({ id: `${id}/${edge}`, label: `${label} · ${edge}`, type: "date", value: text(dates[edge] ?? dates[alternate]) },
          (next) => { if (typeof next === "string") field.setValue({ ...dates, [edge]: next }); });
      }
    } else {
      register({ id, label, type: "date", value: text(current) },
        (next) => { if (typeof next === "string") field.setValue(next); });
    }
    return;
  }
  const inputTypes = ["email", "password", "number", "url"] as const;
  const type = typeName === "TextArea" ? "textarea" : inputTypes.find((item) => item === props.type) ?? "text";
  register({ id, label, type, value: text(current) },
    (next) => { if (typeof next === "string") field.setValue(next); });
}
