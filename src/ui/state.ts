import type { PanelMessage, PluginMessage } from "../protocol";

type CanvasState = Extract<PluginMessage, { type: "canvas-state" }>;

export function statePanel(
  container: HTMLElement,
  summary: HTMLElement,
  send: (message: PanelMessage) => void,
) {
  let session: number | null = null;
  let layout = "";
  type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  let controls = new Map<string, { control: Control; error: HTMLElement }>();

  return (message: CanvasState) => {
    session = message.session;
    const configuration = JSON.stringify(message.fields.map(({ value: _value, error: _error, ...field }) => field));
    if (configuration !== layout) {
      layout = configuration;
      controls = new Map();
      const rows = message.fields.map((field, index) => {
        const row = document.createElement("div");
        row.className = "field";
        let control: Control;
        if (field.type === "select") {
          const select = document.createElement("select");
          const empty = document.createElement("option");
          empty.textContent = "Choose an option";
          empty.disabled = true;
          empty.value = "";
          select.append(empty);
          for (const item of field.options ?? []) {
            const option = document.createElement("option");
            option.value = item.value;
            option.textContent = item.label;
            select.append(option);
          }
          control = select;
        } else if (field.type === "textarea") {
          control = document.createElement("textarea");
        } else {
          const input = document.createElement("input");
          input.type = field.type;
          if (field.min !== undefined) input.min = String(field.min);
          if (field.max !== undefined) input.max = String(field.max);
          if (field.type === "number") input.step = field.step === undefined ? "any" : String(field.step);
          control = input;
        }
        control.addEventListener("change", () => {
          if (session === null) return;
          const value = field.type === "checkbox" ? (control as HTMLInputElement).checked : control.value;
          send({ type: "edit-field", session, field: field.id, value });
        });
        const label = document.createElement("label");
        label.textContent = field.label;
        label.htmlFor = control.id = `canvas-field-${index}`;
        const error = document.createElement("div");
        error.id = `${control.id}-error`;
        error.className = "field-error";
        error.setAttribute("aria-live", "polite");
        controls.set(field.id, { control, error });
        if (field.type === "checkbox") {
          label.className = "checkbox-field";
          label.prepend(control);
        }
        row.append(label);
        if (field.type !== "checkbox") row.append(control);
        row.append(error);
        return row;
      });
      container.replaceChildren(...rows);
    }
    for (const { id, type, value, error } of message.fields) {
      const entry = controls.get(id);
      if (!entry) continue;
      const { control, error: message } = entry;
      message.textContent = error ?? "";
      control.setAttribute("aria-invalid", String(!!error));
      if (error) control.setAttribute("aria-describedby", message.id);
      else control.removeAttribute("aria-describedby");
      if (type === "checkbox") (control as HTMLInputElement).checked = value === true;
      else if (type === "select" || control !== document.activeElement) control.value = String(value);
    }
    summary.textContent = session === null ? "Render a program to inspect its state." :
      Object.keys(message.state).length ? JSON.stringify(message.state, null, 2) : "No state values yet.";
  };
}
