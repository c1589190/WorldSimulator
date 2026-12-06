export function mapWindows(workspace: HTMLElement) {
  let depth = 0;
  const windows = [...workspace.querySelectorAll<HTMLElement>(".map-window")];
  const focusOrder = new Map<HTMLElement, number>();
  const closeActions = new Map<string, () => void>();
  function raise(window: HTMLElement) {
    focusOrder.set(window, ++depth);
    const base = window.dataset.layer === "dialog" ? 130 : window.dataset.layer === "inspector" ? 115 : 100;
    const peers = windows.filter(item => item.dataset.layer === window.dataset.layer)
      .sort((a, b) => (focusOrder.get(a) ?? 0) - (focusOrder.get(b) ?? 0));
    peers.forEach((item, index) => { item.style.zIndex = String(base + index); });
  }

  function set(id: string, open: boolean) {
    const window = document.getElementById(id);
    if (!window) return;
    window.hidden = !open;
    if (open) raise(window);
    workspace.classList.toggle("has-primary-window", windows.some(item => item.dataset.layer === "primary" && !item.hidden));
    workspace.classList.toggle("has-market-window", !document.getElementById("market-window")?.hidden);
    for (const trigger of document.querySelectorAll<HTMLElement>(`[aria-controls="${id}"]`)) {
      trigger.setAttribute("aria-expanded", String(open));
    }
  }

  function close(id: string) {
    const action = closeActions.get(id);
    if (action) action();
    else set(id, false);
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
    bar.querySelector("[data-close-window]")?.addEventListener("click", () => close(window.id));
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
    const active = windows.filter(window => !window.hidden).sort((a, b) =>
      Number(getComputedStyle(b).zIndex) - Number(getComputedStyle(a).zIndex) ||
      (focusOrder.get(b) ?? 0) - (focusOrder.get(a) ?? 0))[0];
    if (active) close(active.id);
  });
  return { show: (id: string) => set(id, true), hide: (id: string) => set(id, false),
    onClose: (id: string, action: () => void) => closeActions.set(id, action),
    toggle: (id: string) => set(id, document.getElementById(id)?.hidden ?? true) };
}
