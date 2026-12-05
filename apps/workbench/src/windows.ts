export function mapWindows(workspace: HTMLElement) {
  let depth = 100;
  const windows = [...workspace.querySelectorAll<HTMLElement>(".map-window")];
  function raise(window: HTMLElement) { window.style.zIndex = String(++depth); }

  function set(id: string, open: boolean) {
    const window = document.getElementById(id);
    if (!window) return;
    window.hidden = !open;
    if (open) raise(window);
    for (const trigger of document.querySelectorAll<HTMLElement>(`[aria-controls="${id}"]`)) {
      trigger.setAttribute("aria-expanded", String(open));
    }
  }

  function keepVisible(window: HTMLElement, left: number, top: number) {
    const edge = 6;
    window.style.left = Math.min(Math.max(edge, left), Math.max(edge, workspace.clientWidth - window.offsetWidth - edge)) + "px";
    window.style.top = Math.min(Math.max(edge, top), Math.max(edge, workspace.clientHeight - window.offsetHeight - edge)) + "px";
    window.style.right = "auto";
    window.style.bottom = "auto";
  }

  for (const window of windows) {
    const bar = window.querySelector<HTMLElement>(".window-bar")!;
    window.addEventListener("pointerdown", () => raise(window));
    bar.querySelector("[data-close-window]")?.addEventListener("click", () => set(window.id, false));
    if (window.hasAttribute("data-fixed")) continue;
    let drag: { pointer: number; x: number; y: number; left: number; top: number } | undefined;
    bar.addEventListener("pointerdown", event => {
      if (event.button !== 0 || (event.target instanceof Element && event.target.closest("button"))) return;
      const bounds = window.getBoundingClientRect();
      const base = workspace.getBoundingClientRect();
      drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: bounds.left - base.left, top: bounds.top - base.top };
      bar.setPointerCapture(event.pointerId);
    });
    bar.addEventListener("pointermove", event => {
      if (drag?.pointer !== event.pointerId) return;
      keepVisible(window, drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y);
    });
    bar.addEventListener("lostpointercapture", () => { drag = undefined; });
  }

  globalThis.addEventListener("resize", () => {
    for (const window of windows) {
      if (!window.hidden && window.style.left) keepVisible(window, window.offsetLeft, window.offsetTop);
    }
  });
  workspace.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    const active = windows.filter(window => !window.hidden).sort((a, b) => Number(b.style.zIndex) - Number(a.style.zIndex))[0];
    if (active) set(active.id, false);
  });
  return { show: (id: string) => set(id, true), hide: (id: string) => set(id, false),
    toggle: (id: string) => set(id, document.getElementById(id)?.hidden ?? true) };
}
