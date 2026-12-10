import type { PanelMessage, PluginMessage } from "../protocol";

type CanvasState = Extract<PluginMessage, { type: "canvas-state" }>;

export function statePanel(
  container: HTMLElement,
  summary: HTMLElement,
  send: (message: PanelMessage) => void,
) {
  let session: number | null = null;
  let layout = "";
  let controls = new Map<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>();

  return (message: CanvasState) => {
    session = message.session;
    const configuration = JSON.stringify(message.fields.map(({ value: _value, ...field }) => field));
    if (configuration !== layout) {
      layout = configuration;
      controls = new Map();
      const rows = message.fields.map((field) => {
        const row = document.createElement("label");
        row.className = field.type === "checkbox" ? "checkbox-field" : "field";
        let control: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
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
        controls.set(field.id, control);
        if (field.type === "checkbox") row.append(control, field.label);
        else row.append(field.label, control);
        return row;
      });
      container.replaceChildren(...rows);
    }
    for (const { id, type, value } of message.fields) {
      const control = controls.get(id);
      if (!control) continue;
      if (type === "checkbox") (control as HTMLInputElement).checked = value === true;
      else if (type === "select" || control !== document.activeElement) control.value = String(value);
    }
    summary.textContent = session === null ? "Render a program to inspect its state." :
      Object.keys(message.state).length ? JSON.stringify(message.state, null, 2) : "No state values yet.";
  };
}
