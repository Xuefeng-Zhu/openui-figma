import type { PanelMessage, PluginMessage } from "../protocol";

type CanvasState = Extract<PluginMessage, { type: "canvas-state" }>;

export function toolPanel(container: HTMLElement, send: (message: PanelMessage) => void) {
  let previous = "";
  return ({ session, tools }: CanvasState) => {
    const signature = JSON.stringify([session, tools]);
    if (signature === previous) return;
    previous = signature;
    container.hidden = !tools.length;
    container.replaceChildren(...tools.map(({ id, kind, status, error }) => {
      const row = document.createElement("div");
      row.className = "controls";
      const message = document.createElement("p");
      message.setAttribute("role", "status");
      message.textContent = error ?? `${kind} ${id} · ${status === "loading" ? "Loading…" : "Complete"}`;
      row.append(message);
      if (session !== null && status === "error") {
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "secondary";
        retry.textContent = "Retry";
        retry.setAttribute("aria-label", `Retry ${kind} ${id}`);
        retry.addEventListener("click", () => send({ type: "retry-tool", session, statement: id }));
        row.append(retry);
      }
      return row;
    }));
  };
}
