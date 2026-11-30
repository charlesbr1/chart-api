// toast-registry.ts — the seam that lets tier-locked readers reach the Toast notifier.
//
// Toast (src/ui/toast.ts, T4) is the app-wide toast/snackbar (show/dismiss). Its ESM consumers span tiers the
// provider sits ABOVE: chart-ui widgets (T2 — toolbar-items, controls-3d) + arcade games. A T2 module cannot
// `import` a T4 module without a layering inversion (the old `window.Toast` global hid that edge). This module
// is T2 (the lowest reader tier) and imports NOTHING, so every reader imports it legally: T2 same-tier, the T4
// provider downward to self-register. Same shape as wos-modal-registry.ts / settings-popup-registry.ts.
//
// The provider calls setToast() at module top-level; wherever a page loads toast (it stays a TIER_A module entry
// — its snackbars fire on every page, e.g. the SW-update prompt from sw-register), the seam is populated.
// esbuild `splitting` folds this into ONE shared chunk (single instance). CLASSIC/lazy readers that can't import
// (admin-button/sw-register/auth/blog-admin/editor-admin-pane) instead dispatch a `wos:toast` CustomEvent that
// the provider listens for — so they need neither this seam nor a window global.

let _toast: any = null;

/** Register the Toast API (called by src/ui/toast.ts at module load). */
export function setToast(x: any): void { _toast = x; }
/** The registered Toast API, or null on a page/graph that never loaded toast. */
export function getToast(): any { return _toast; }
