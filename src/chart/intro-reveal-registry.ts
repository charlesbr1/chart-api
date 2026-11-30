// intro-reveal-registry — the T3 seam that lets the chart lib reach the GPU chart-entrance reveal FACTORY
// (createIntroReveal) without bundling the ~43KB WebGPU reveal graph onto every page the chart lib loads.
//
// `createIntroReveal` is defined in chart-3d/intro-reveal (T2) but pulls in a heavy webgpu/* + reveal-instances
// graph. chart/index (T3) reads it via api.playIntro — which is ONLY ever called from the training game modules
// (training.html). A direct T3→T2 import is tier-legal, but it would drag the reveal payload into the chart lib's
// shared chunk → loaded on chart.html + editor.html for a capability those pages never invoke. So instead the
// training-only intro-reveal-boot (T4) SELF-REGISTERS the factory here (downward T4→T3; this seam imports nothing,
// so registering pulls in no heavy code), and chart/index reads it via the getter — same-tier, payload-free.
//
// Absence is graceful and preserves today's behaviour exactly: on chart.html/editor.html the boot never loads →
// nobody registers → the getter returns null → ensureIntroReveal returns null → playIntro no-ops (and playIntro is
// never called there anyway). esbuild `splitting` folds this into ONE shared chunk on training.html (across the
// intro-reveal-boot + chart-boot/training graphs), so the registered factory is the one chart/index reads.
//
// The factory keeps the opaque `(opts:any)=>any` latitude the retired window.IntroReveal.createIntroReveal carried;
// the honest createIntroReveal(opts)→driver signature stays on the T2 side.
let _factory: ((opts: any) => any) | null = null;

export function setIntroRevealFactory(f: typeof _factory): void {
  _factory = f;
}

export function getIntroRevealFactory(): typeof _factory {
  return _factory;
}
