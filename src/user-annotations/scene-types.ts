/**
 * App-specific drawing registry for the virtualized scene (chart-render/drawings).
 *
 * The scene is generic; this registry makes its output visually/parse-faithful to the legacy
 * user-annotations/render.js so swapping the renderer is a visual no-op: same class names
 * (user-line / user-anchor / user-anchor-halo / fib-line / fib-label / fib-anchor*), same hover
 * halos + snapped + erase-hover + hoverPart anchor sizing, same fire data-attrs (arcade contract),
 * same blink/glow/dash/color cosmetics.
 *
 * Geometry (barExtent / priceExtent / hitTest) is reused from the engine's default registry — only
 * render() is overridden. Keys match the reducer's line.kind (the scene is created with typeOf:
 * d => d.kind). Cosmetics are read LIVE off the shared line object (line-settings / fire-effect mutate
 * it in place), so a full re-render reflects them with no extra wiring.
 *
 * App-specific render inputs travel on ctx.view: { eraseMode, extraClass, hoverPart, halo:{sky,amber,
 * ruby}, fibLevels }. isHover = ctx.hoverId === d.id (the scene sets hoverId from the reducer hoverIdx).
 */
import { REGISTRY as BASE, addFire, textFontPx, textBox, textLines, textAnchor, TEXT_LINE_H, fibLevelAlphas, fibBakeOpacity, lineFamilyDraw, lineArrowPoints, boxGeomPart } from '../chart-render/drawings/types.ts';
import type { Part, Attrs, Drawing, DrawCtx, RegistryEntry } from '../chart-render/drawings/types.ts';

// ── Display-side stamp shapes (this leaf TYPES the augments siblings stamp onto a line for the chips) ───────────
// These mirror the producer contracts (lifecycle/sentinel · plan · convict · selfgrade) and are the precise shapes
// the chip renderers consume off d._life/_lifeB/_plan/_convict/_selfgrade/_selfgradeH. The string-literal unions are
// re-declared type-only here (the producers keep them module-local; importing the *value* const arrays would change
// the executable JS) — single-source within this leaf, erased at compile so the runtime stays byte-identical.
type LifeState = 'armé' | 'touché' | 'cassé' | 'retesté' | 'inversé' | 'retiré';
type PlanState = 'armé' | 'déclenché' | 'cible' | 'stop' | 'ambigu';
type ConvictCall = 'haussier' | 'baissier' | 'range';
type ConvictState = 'hit' | 'miss' | 'undecided' | 'pending';

/** The stamped `_life` / `_lifeB` lifecycle augment (sentinel.ts evaluateSentinelEdges) — what the #88 chip reads. */
export interface LifeChip {
  state: LifeState;
  role?: string | null;
  provisional?: boolean;
  arbTf?: string;            // arbitration TF declared on the chip (e.g. '1h' / '1d')
  edge?: string;             // 'top'/'bottom' for 2-edge kinds (rect/channel)
  evalNull?: boolean;        // armed but no closed bar since arming → « ARMÉ ⏳ »
  settledTransitions?: number;
  decidedEpoch?: number | null;  // the deciding-close epoch (terse date on the chip)
  stampEpoch?: number | null;    // the last-closed-bar epoch the verdict was read from (freeze tooltip)
  count?: number;
}
/** The stamped `_plan` armed-position augment (plan.ts resolvePlan) — what the #89 chip reads. */
export interface PlanChip {
  version?: string;
  state: PlanState;
  degenerate?: boolean;      // upside-down / flat setup → « SETUP INCOHÉRENT »
  stampEpoch?: number | null;
  filledBar?: number;
  decidedBar?: number | null;
  decidedEpoch?: number | null;
  realizedR?: number | null;
  ambiguous?: boolean;
}
/** The stamped `_convict` conviction augment (convict.ts resolveConvict) — what the #102 chip reads. */
export interface ConvictChip {
  version?: string;
  bar?: number;
  call?: ConvictCall | null;     // the directional call (membership-narrowed at the source → ConvictCall|null)
  confidence?: string | null;
  horizon?: number;
  state: ConvictState;           // grading state (always stamped by the resolver)
  verdict?: string | null;
}
/** The stamped `_selfgrade` trendline-rides augment (selfgrade.ts resolveTrendlineGrade) — #79. */
export interface GradeRides {
  version?: string;
  kind: 'rides';
  touchCount: number;
  rides: { bar: number, price: number }[];
  spanBars: number;
  gradable: boolean;
  warmupPivots?: number;
  evaluablePivots: number;
  young: boolean;
}
/** The stamped `_selfgradeH` hline-touches augment (selfgrade.ts resolveHlineGrade) — #79. */
export interface GradeTouches {
  version?: string;
  kind: 'touches';
  touches: number;
  broken: boolean;
  spanBars: number;
  provisional: boolean;
  belowFloor?: boolean;
}
/** The per-drawing cosmetic derivation (hover/erase state class + inline stroke style + dash pattern). */
interface Cosmetics { isHover: boolean; stateCls: string; style: string; dash: string | null; }

const f1 = (v: number): number => Math.round(v * 10) / 10;

// Sentinelle (#88) — chip text from a stamped line._life. Honesty: provisional → hollow « ? » (NOT on
// retiré, which is dateless terminal by construction); evalNull → « armé ⏳ » (no closed bar since arm).
// The DECIDING-CLOSE DATE is part of the chip so a verdict reads as a closed-bar RELECTURE, never as a
// live « alerte » (roadmap §5): « CASSÉ · 1d · 12 mars » = broke on a closed 12-mars bar, not just now.
const LIFE_LABEL: Record<LifeState, string> = { 'armé': 'ARMÉ', 'touché': 'TOUCHÉ', 'cassé': 'CASSÉ', 'retesté': 'RETESTÉ', 'inversé': 'INVERSÉ', 'retiré': 'RETIRÉ' };
const CHIP_MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
function chipDate(sec: number | null | undefined): string {
  if (!Number.isFinite(sec)) return '';
  const d = new Date((sec as number) * 1000);   // arg form (NOT argless) — pure, deterministic from the stamped epoch. Number.isFinite proved it finite (not a TS type-guard) → type-only cast, value unchanged
  return d.getUTCDate() + ' ' + CHIP_MONTHS[d.getUTCMonth()];
}
// full date incl. year — the data-FRESHNESS anchor (vs chipDate's terse deciding date)
function chipDateFull(sec: number | null | undefined): string {
  if (!Number.isFinite(sec)) return '';
  const d = new Date((sec as number) * 1000);   // Number.isFinite proved it finite (not a TS type-guard) → type-only cast, value unchanged
  return d.getUTCDate() + ' ' + CHIP_MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}
// Hover tooltip on the chip: makes the FREEZE explicit (« données arrêtées au [date] · détecté à la
// relecture ») so a verdict never reads as a live alert (roadmap §5). stampEpoch = the last CLOSED bar
// the verdict was read from. Empty when there's no closed bar yet (a just-armed level on a fresh chart).
export function lifeChipTitle(life: LifeChip | null | undefined): string {
  if (!life || !Number.isFinite(life.stampEpoch)) return '';
  const tf = life.arbTf ? life.arbTf + ' ' : '';
  return 'Données ' + tf + 'arrêtées au ' + chipDateFull(life.stampEpoch) + ' · détecté à la relecture';
}
export function lifeChipText(life: LifeChip | null | undefined): string {
  if (!life) return '';
  const tf = life.arbTf ? ' · ' + life.arbTf : '';
  if (life.evalNull) return 'ARMÉ ⏳' + tf;
  let t = LIFE_LABEL[life.state] || String(life.state || '').toUpperCase();
  if (life.provisional && life.state !== 'retiré') t += ' ?';
  // the deciding-close date (retiré is terminal/dateless by contract — no date)
  const date = life.state !== 'retiré' ? chipDate(life.decidedEpoch) : '';
  return t + tf + (date ? ' · ' + date : '');
}
const SENTINEL_CHAR_PX = 6.2;
// Sentinelle chip parts (bg rect + text) anchored at (x, y), in the given render group. Shared by the
// hline (group 'fixed', rides the full-width line at padX) and the oblique trendline (group 'pan', rides
// its rightmost anchor — the "now" end where the verdict matters). The <title> carries the freeze stamp.
function sentinelChipParts(life: LifeChip, x: number, y: number, group: string, suffix = ''): Part[] {
  const txt = lifeChipText(life);
  const w = Math.round(txt.length * SENTINEL_CHAR_PX) + 12;
  const stateCls = ' sentinel-chip--' + (life.evalNull ? 'attente' : life.state)
    + (life.provisional && life.state !== 'retiré' ? ' provisional' : '');
  return [   // suffix keeps the 2 chips of a rect/channel uniquely keyed (the reconciler dedupes by key within a drawing)
    { key: 'lifeBg' + suffix, tag: 'rect', group, cls: 'sentinel-chip-bg' + stateCls, attrs: { x: f1(x), y: f1(y - 8), width: w, height: 15, rx: 3 }, titleText: lifeChipTitle(life) },
    { key: 'lifeTx' + suffix, tag: 'text', group, cls: 'sentinel-chip-tx' + stateCls, attrs: { x: f1(x + 6), y: f1(y + 3) }, text: txt },
  ];
}

// #89 Plan armé — chip from a stamped position._plan (the armed-position augment, sibling of the Sentinelle chip).
// Honesty: « ambigu » first-class (a bar spanning stop+cible → ordre intra-barre inconnu) ; descriptive (relecture
// d'une clôture), jamais une alerte live ; le R réalisé + la date décisive n'apparaissent qu'une fois résolu.
const PLAN_LABEL: Record<PlanState, string> = { 'armé': 'ARMÉ', 'déclenché': 'DÉCLENCHÉ', 'cible': 'CIBLE', 'stop': 'STOP', 'ambigu': 'AMBIGU' };
export function planChipText(plan: PlanChip | null | undefined): string {
  if (!plan) return '';
  if (plan.degenerate) return 'SETUP INCOHÉRENT';   // geometry-agnostic: true for a wrong-side stop AND a flat level (stop===entrée / cible===entrée) — all three route here (plan.js), so don't claim « mauvais côté » for the flat cases
  let t = PLAN_LABEL[plan.state] || String(plan.state || '').toUpperCase();
  if (plan.state === 'cible') t += ' ✓'; else if (plan.state === 'stop') t += ' ✗'; else if (plan.state === 'ambigu') t += ' ?';
  if (plan.realizedR != null && Number.isFinite(plan.realizedR)) { const rr = Math.round(Math.abs(plan.realizedR) * 10) / 10; t += ' · ' + (plan.realizedR >= 0 ? '+' : '−') + String(rr).replace('.', ',') + 'R'; }
  const date = plan.decidedEpoch != null ? chipDate(plan.decidedEpoch) : '';
  if (date) t += ' · ' + date;
  return t;
}
// Plan chip parts (bg rect + text), riding the entry line's right end. State class drives the colour (cible vert /
// stop ruby / ambigu ambre hollow / armé-déclenché neutre) ; un setup degenerate prend le ruby « degenerate » (accord
// avec la boîte .warn rouge sous lui, pas le sky calme « armé »). Le hachuré ambigu vient de --ambigu (pas d'autre classe).
export function planChipParts(plan: PlanChip, x: number, y: number, group: string): Part[] {
  const txt = planChipText(plan);
  if (!txt) return [];
  const w = Math.round(txt.length * SENTINEL_CHAR_PX) + 12;
  const cls = ' plan-chip--' + (plan.degenerate ? 'degenerate' : plan.state);
  return [
    { key: 'planBg', tag: 'rect', group, cls: 'plan-chip-bg' + cls, attrs: { x: f1(x), y: f1(y - 8), width: w, height: 15, rx: 3 } },
    { key: 'planTx', tag: 'text', group, cls: 'plan-chip-tx' + cls, attrs: { x: f1(x + 6), y: f1(y + 3) }, text: txt },
  ];
}

// #102 Tampon de conviction chip — « <CALL> · <confidence> → <verdict> <glyph> ». Reads from _convict (the host stamp):
// your call + confidence, then whether it matched the strict bias. hit JUSTE ✓ (mint) / miss MANQUÉ ✗ (ruby) /
// undecided INDÉCIS ? (amber — market not unanimous) / pending EN COURS (neutral — horizon not closed). Honest: the
// glyph + verdict appear ONLY once graded; pending/undecided are shown plainly, never a forced win.
const CONVICT_VERDICT_LABEL: Record<ConvictState, string> = { hit: 'JUSTE', miss: 'MANQUÉ', undecided: 'INDÉCIS', pending: 'EN COURS' };
const CONVICT_CALL_LABEL: Record<ConvictCall, string> = { haussier: 'HAUSSIER', baissier: 'BAISSIER', range: 'RANGE' };
export function convictChipText(cv: ConvictChip | null | undefined): string {
  if (!cv || !cv.call) return '';
  let t = CONVICT_CALL_LABEL[cv.call] || String(cv.call).toUpperCase();
  if (cv.confidence) t += ' · ' + cv.confidence;
  const v = CONVICT_VERDICT_LABEL[cv.state];
  if (v) {
    t += ' → ' + v;
    if (cv.state === 'hit') t += ' ✓'; else if (cv.state === 'miss') t += ' ✗'; else if (cv.state === 'undecided') t += ' ?';
  }
  return t;
}
export function convictChipParts(cv: ConvictChip | null | undefined, x: number, y: number, group: string): Part[] {
  const txt = convictChipText(cv);
  if (!txt) return [];
  const w = Math.round(txt.length * SENTINEL_CHAR_PX) + 12;
  const cls = ' convict-chip--' + ((cv && cv.state) || 'pending');
  return [
    { key: 'cvBg', tag: 'rect', group, cls: 'convict-chip-bg' + cls, attrs: { x: f1(x), y: f1(y - 8), width: w, height: 15, rx: 3 } },
    { key: 'cvTx', tag: 'text', group, cls: 'convict-chip-tx' + cls, attrs: { x: f1(x + 6), y: f1(y + 3) }, text: txt },
  ];
}

// #79 Auto-évaluation des tracés (Self-grading) — chips from a stamped _selfgrade (trendline rides) / _selfgradeH (hline
// touches). COUNTS only with a « ~ » TILDE (the w=3 fractal + the ATR tolerance are heuristics, never ground truth); no
// percent, no « support » claim. The « percée » amber tint reads the `broken` flag (currently broken: a decisive close-through, never a wick).
export function gradeRidesChipText(g: GradeRides | null | undefined): string {
  if (!g || g.kind !== 'rides' || !(g.touchCount > 0)) return '';   // 0 rides → no chip (the line DIMS instead — the silent « meaningless » lesson)
  return '~' + g.touchCount + ' pivot' + (g.touchCount > 1 ? 's' : '');
}
export function gradeRidesChipParts(g: GradeRides | null | undefined, x: number, y: number, group: string): Part[] {
  const txt = gradeRidesChipText(g);
  if (!txt) return [];
  const w = Math.round(txt.length * SENTINEL_CHAR_PX) + 12;
  return [
    { key: 'sgBg', tag: 'rect', group, cls: 'grade-chip-bg grade-chip--ride', attrs: { x: f1(x), y: f1(y - 8), width: w, height: 15, rx: 3 } },
    { key: 'sgTx', tag: 'text', group, cls: 'grade-chip-tx grade-chip--ride', attrs: { x: f1(x + 6), y: f1(y + 3) }, text: txt },
  ];
}
export function gradeTouchesChipText(g: GradeTouches | null | undefined): string {
  if (!g || g.kind !== 'touches') return '';
  const broken = !!g.broken;
  if (g.touches === 0 && !broken && !g.provisional) return '';      // an untested level → no badge (not « meaningless », just not yet approached) — never dim an hline
  const state = broken ? 'percée' : (g.provisional ? 'test en cours' : 'intacte');   // « percée » = currently broken (the level no longer holds)
  // 0 TERMINATED touches + an open episode → drop the « ~0 touche » (it reads as a contradiction): just « test en cours · M barres »
  const count = (g.touches === 0 && !broken && g.provisional) ? '' : ('~' + g.touches + ' touche' + (g.touches > 1 ? 's' : '') + ' · ');
  return count + state + ' · ' + g.spanBars + ' barre' + (g.spanBars > 1 ? 's' : '');
}
export function gradeTouchesChipParts(g: GradeTouches, x: number, y: number, group: string): Part[] {
  const txt = gradeTouchesChipText(g);
  if (!txt) return [];
  const w = Math.round(txt.length * SENTINEL_CHAR_PX) + 12;
  const broken = !!g.broken;
  const cls = ' grade-chip--' + (broken ? 'percée' : 'intacte') + (!broken && g.provisional ? ' provisional' : '');
  return [
    { key: 'sghBg', tag: 'rect', group, cls: 'grade-chip-bg' + cls, attrs: { x: f1(x), y: f1(y - 8), width: w, height: 15, rx: 3 } },
    { key: 'sghTx', tag: 'text', group, cls: 'grade-chip-tx' + cls, attrs: { x: f1(x + 6), y: f1(y + 3) }, text: txt },
  ];
}

function cosmetics(d: Drawing, ctx: DrawCtx): Cosmetics {
  const v = ctx.view!, isHover = ctx.hoverId === d.id;   // the app registry is only ever driven by scene.js, which sets _ctx.view before any render method runs (scene.ts ctxFor) → view is present
  const stateCls = (v.eraseMode && isHover ? ' erase-hover' : (isHover ? ' hover' : '')) + (v.extraClass || '')
    + (d.blink ? ' user-line--blink' : '') + (d.glow ? ' user-line--glow' : '');
  let style = d.color ? `stroke:${d.color};` : '';
  if (d.glow) { const gc = d.color ? d.color.replace(/,\s*[\d.]+\)/, ',0.85)') : 'rgba(76,201,240,0.85)'; style += `--user-line-glow-color:${gc};`; }
  const dash = d.dashStyle === 'dashed' ? '8 5' : d.dashStyle === 'dotted' ? '2 4' : null;
  return { isHover, stateCls, style, dash };
}
function lineAttrs(x1: number, y1: number, x2: number, y2: number, cos: Cosmetics, d: Drawing): Attrs {
  const attrs: Attrs = { x1, y1, x2, y2 };
  if (cos.style) attrs.style = cos.style;
  if (cos.dash) attrs['stroke-dasharray'] = cos.dash;
  addFire(attrs, d);
  return attrs;
}
// Hover halos + draggable anchors for a 2-point drawing (trendline / fib), matching render.js.
function endpointDeco(parts: Part[], d: Drawing, ctx: DrawCtx, x1: number, y1: number, x2: number, y2: number): void {
  const v = ctx.view!, halo = v.halo, eraseMode = v.eraseMode, eCls = eraseMode ? ' erase-hover' : '';   // scene-driven → view present (see cosmetics)
  const g1 = eraseMode ? halo.ruby : (d.p1.snapped ? halo.amber : halo.sky);
  const g2 = eraseMode ? halo.ruby : (d.p2.snapped ? halo.amber : halo.sky);
  parts.push({ key: 'h1', tag: 'circle', group: 'pan', cls: 'user-anchor-halo', attrs: { cx: x1, cy: y1, r: 14, fill: `url(#${g1})` } });
  parts.push({ key: 'h2', tag: 'circle', group: 'pan', cls: 'user-anchor-halo', attrs: { cx: x2, cy: y2, r: 14, fill: `url(#${g2})` } });
  parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: (d.p1.snapped ? 'user-anchor snapped' : 'user-anchor') + eCls, attrs: { cx: x1, cy: y1, r: v.hoverPart === 'p1' ? 6 : 5 } });
  parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: (d.p2.snapped ? 'user-anchor snapped' : 'user-anchor') + eCls, attrs: { cx: x2, cy: y2, r: v.hoverPart === 'p2' ? 6 : 5 } });
}

const trendline: RegistryEntry = {
  barExtent: BASE.trendline.barExtent, priceExtent: BASE.trendline.priceExtent, hitTest: BASE.trendline.hitTest, screenSize: BASE.trendline.screenSize,
  render(d, ctx) {
    const cos = cosmetics(d, ctx);
    // #79 Auto-évaluation: only un-armed lines self-grade (an armed line shows its Sentinelle _life instead). The
    // line DIMS to ~40 % only when it rides NOTHING and is gradable + not young (a fresh line's right pivots have
    // not confirmed yet → never call a young line meaningless). Appended in the LEAF (not the shared cosmetics).
    const sg: GradeRides | null = (!d.sentinel && d._selfgrade && d._selfgrade.kind === 'rides') ? d._selfgrade : null;   // d._selfgrade is the host-stamped augment (Drawing's open index → any) narrowed to its precise shape at the read boundary
    // dim only when the line rode NOTHING out of pivots it could actually evaluate (evaluablePivots>0): a region with
    // no swings, or one where every in-span pivot was still in the ATR warmup, is « not assessable », not « meaningless ».
    const dim = (sg && sg.touchCount === 0 && sg.evaluablePivots > 0 && sg.gradable && !sg.young) ? ' user-line--dim' : '';
    // line family (trendline / ray / xline / arrow are ONE kind): the line part rides the EXTENDED endpoints
    // (ray/xline span the pane), the anchors/handles/chip ride the raw anchors. lineFamilyDraw is the single
    // geometry source shared with the engine kind. Non-extended → the anchors verbatim (byte-identical render).
    const g = lineFamilyDraw(ctx, d);
    const x1 = f1(g.ax1), y1 = f1(g.ay1), x2 = f1(g.ax2), y2 = f1(g.ay2);   // raw anchors (the #79 dots/chip + the _life chip ride these)
    const parts: Part[] = [{ key: 'line', tag: 'line', group: 'pan', cls: 'user-line' + cos.stateCls + dim, attrs: lineAttrs(f1(g.x1), f1(g.y1), f1(g.x2), f1(g.y2), cos, d) }];
    // arrowheads (flèche preset) ride the anchors; fill follows the line colour; erase-hover tints via the CSS
    // class (parity with the line — a coloured line keeps its inline stroke under erase-hover too).
    if (d.arrowStart || d.arrowEnd) {
      const eCls = (ctx.view!.eraseMode && cos.isHover) ? ' erase-hover' : '';   // scene-driven → view present (see cosmetics)
      const aStyle = d.color ? `fill:${d.color}` : null;
      if (d.arrowStart) { const ap: Attrs = { points: lineArrowPoints(g.ax1, g.ay1, g.ax1 - g.ax2, g.ay1 - g.ay2) }; if (aStyle) ap.style = aStyle; parts.push({ key: 'arS', tag: 'polygon', group: 'pan', cls: 'user-line-arrow' + eCls, attrs: ap }); }
      if (d.arrowEnd) { const ap: Attrs = { points: lineArrowPoints(g.ax2, g.ay2, g.ax2 - g.ax1, g.ay2 - g.ay1) }; if (aStyle) ap.style = aStyle; parts.push({ key: 'arE', tag: 'polygon', group: 'pan', cls: 'user-line-arrow' + eCls, attrs: ap }); }
    }
    // Sentinelle chip (#88) on an armed oblique: ride the RIGHTMOST anchor (the recent "now" end), 'pan'
    // group so it tracks the line on a scroll. The lifecycle watches the line's forward PROJECTION; the
    // chip's deciding-close date says WHEN the verdict fired (possibly beyond the drawn segment).
    if (d._life) {
      const rightP2 = d.p2.bar >= d.p1.bar;
      const ax = rightP2 ? x2 : x1, ay = rightP2 ? y2 : y1;
      for (const p of sentinelChipParts(d._life, ax + 6, ay, 'pan')) parts.push(p);
    }
    // #79: mint dots on the ridden pivots (markers sit ON the line — the projected price) + a « ~N pivots » chip
    // at the rightmost anchor (the recent end), 'pan' so they track on scroll.
    if (sg && sg.touchCount > 0) {
      for (let i = 0; i < sg.rides.length; i++) {
        const r = sg.rides[i];
        parts.push({ key: 'sgm' + i, tag: 'circle', group: 'pan', cls: 'grade-pivot-mark', attrs: { cx: f1(ctx.barToX(r.bar)), cy: f1(ctx.priceToY(r.price)), r: 4 } });
      }
      const rightP2 = d.p2.bar >= d.p1.bar;
      const ax = rightP2 ? x2 : x1, ay = rightP2 ? y2 : y1;
      for (const p of gradeRidesChipParts(sg, ax + 6, ay, 'pan')) parts.push(p);
    }
    if (cos.isHover) endpointDeco(parts, d, ctx, x1, y1, x2, y2);
    return parts;
  },
};

const hline: RegistryEntry = {
  infinite: true, barExtent: BASE.hline.barExtent, priceExtent: BASE.hline.priceExtent, hitTest: BASE.hline.hitTest,
  screenSize: BASE.hline.screenSize, lodCell: BASE.hline.lodCell, lodBadge: BASE.hline.lodBadge,
  render(d, ctx) {
    const cos = cosmetics(d, ctx);
    // #79 Auto-évaluation: un-armed hlines self-grade (an armed level shows its Sentinelle _life instead). The line
    // tints AMBER « broken » only when the level is CURRENTLY broken (sgh.broken) — never a wick, never a stale verdict. No dim for an hline (an
    // untested level is not « meaningless », just not yet approached → simply no badge).
    const sgh: GradeTouches | null = (!d.sentinel && d._selfgradeH && d._selfgradeH.kind === 'touches') ? d._selfgradeH : null;   // narrowed at the host-stamp read boundary (d._selfgradeH is Drawing's open-index any)
    // A user-coloured line keeps its inline stroke under the amber « percée » tint (the --broken CSS rule has no
    // !important — deliberate parity with erase-hover): the « percée » verdict is still carried by the BADGE, so a
    // coloured line is never silently un-graded. The amber stroke is the tint for the default (uncoloured) hline.
    const broken = (sgh && sgh.broken) ? ' user-line--broken' : '';
    const y = f1(ctx.priceToY(d.price));
    const parts: Part[] = [{ key: 'line', tag: 'line', group: 'fixed', cls: 'user-line' + cos.stateCls + broken, attrs: lineAttrs(f1(ctx.padX), y, f1(ctx.xR), y, cos, d) }];
    // Sentinelle chip (#88): an armed level shows its lifecycle state at the left, riding the line's y.
    if (d._life) for (const p of sentinelChipParts(d._life, ctx.padX + 4, y, 'fixed')) parts.push(p);
    // #79: the « ~N touches · intacte|percée|test en cours · M barres » badge at the left, riding the line's y.
    else if (sgh) for (const p of gradeTouchesChipParts(sgh, ctx.padX + 4, y, 'fixed')) parts.push(p);
    return parts;
  },
};

// vertical / time line (#7) — bar-anchored full-height marker, app cosmetics (color/dash/glow/blink).
// Distinct `user-vline` class is load-bearing: the arcade wall-readers key on `user-line`.
const vline: RegistryEntry = {
  barExtent: BASE.vline.barExtent, priceExtent: BASE.vline.priceExtent, hitTest: BASE.vline.hitTest, screenSize: BASE.vline.screenSize,
  render(d, ctx) {
    const v = ctx.view!;   // scene-driven → view present (see cosmetics); the v ? … guard below is the legacy band-finiteness path, preserved verbatim
    // priceHi/priceLo are optional on the shared DrawView but the app ALWAYS sets them (render.ts UAView: priceLo/priceHi:number, default ±Infinity → caught by the finite-guard below). Type-only cast, mirroring scene.ts (`view.priceHi as number`).
    const T = v ? ctx.priceToY(v.priceHi as number) : NaN, B = v ? ctx.priceToY(v.priceLo as number) : NaN;
    if (!Number.isFinite(T) || !Number.isFinite(B)) return [];   // ±Infinity band (hidden chart) → no NaN line
    const cos = cosmetics(d, ctx);
    const x = f1(ctx.barToX(d.bar));
    const parts: Part[] = [{ key: 'line', tag: 'line', group: 'pan', cls: 'user-vline' + cos.stateCls, attrs: lineAttrs(x, f1(T), x, f1(B), cos, d) }];
    // #102 Tampon de conviction: a vline carrying a call shows its graded conviction chip near the top of the line.
    if (d._convict && d.call) for (const p of convictChipParts(d._convict, ctx.barToX(d.bar) + 6, f1(T) + 16, 'pan')) parts.push(p);
    if (cos.isHover) {
      const my = f1((T + B) / 2), halo = v.halo, eCls = v.eraseMode ? ' erase-hover' : '';
      parts.push({ key: 'h', tag: 'circle', group: 'pan', cls: 'user-anchor-halo', attrs: { cx: x, cy: my, r: 14, fill: `url(#${v.eraseMode ? halo.ruby : halo.sky})` } });
      parts.push({ key: 'a', tag: 'circle', group: 'pan', cls: 'user-anchor' + eCls, attrs: { cx: x, cy: my, r: 5 } });
    }
    return parts;
  },
};

const fib: RegistryEntry = {
  barExtent: BASE.fib.barExtent, priceExtent: BASE.fib.priceExtent, hitTest: BASE.fib.hitTest, screenSize: BASE.fib.screenSize,
  render(d, ctx) {
    const v = ctx.view!, FIB = v.fibLevels || [], isHover = ctx.hoverId === d.id;   // scene-driven → view present (see cosmetics)
    const ax1 = ctx.barToX(d.p1.bar), ax2 = ctx.barToX(d.p2.bar), xL = f1(Math.min(ax1, ax2)), xR = f1(ctx.xR);
    const a1p = d.p1.price, a2p = d.p2.price;
    const fibErase = (v.eraseMode && isHover) ? ' erase-hover' : '';
    // Per-level tiering (shared fibLevelAlphas): fade the LABEL before the RAY as levels crowd; bake the
    // per-level tier alpha (scene applyOpacity composes the whole-fib size alpha). Not crowded/pinned →
    // all alphas 1 → no opacity attr, every part pushed → byte-identical to the pre-4c app render.
    const res = fibLevelAlphas(d, FIB, ctx);
    const parts: Part[] = [];
    for (let i = 0; i < res.n; i++) {
      const lvl = FIB[i], y = f1(res.y[i]);
      const rayAttrs = { x1: xL, y1: y, x2: xR, y2: y };
      if (fibBakeOpacity(rayAttrs, res.ray[i])) parts.push({ key: 'fl' + i, tag: 'line', group: 'fixed', cls: 'fib-line ' + lvl.cls + ' no-glow' + fibErase, attrs: rayAttrs });
      const labAttrs = { x: f1(ctx.xR - 6), y: f1(y - 3), 'text-anchor': 'end' };
      if (fibBakeOpacity(labAttrs, res.label[i])) parts.push({ key: 'ft' + i, tag: 'text', group: 'fixed', cls: 'fib-label' + (lvl.key ? ' key' : ''), attrs: labAttrs, text: lvl.label + ' · ' + ctx.fmt(res.price[i]) });
    }
    if (isHover) {
      const x1 = f1(ax1), x2 = f1(ax2), ay1 = f1(ctx.priceToY(a1p)), ay2 = f1(ctx.priceToY(a2p));
      const cos = cosmetics(d, ctx);
      parts.push({ key: 'al', tag: 'line', group: 'pan', cls: 'fib-anchor-line' + cos.stateCls, attrs: { x1, y1: ay1, x2, y2: ay2 } });
      const halo = v.halo, eraseMode = v.eraseMode, eCls = eraseMode ? ' erase-hover' : '';
      const g1 = eraseMode ? halo.ruby : (d.p1.snapped ? halo.amber : halo.sky), g2 = eraseMode ? halo.ruby : (d.p2.snapped ? halo.amber : halo.sky);
      parts.push({ key: 'h1', tag: 'circle', group: 'pan', cls: 'fib-anchor-halo', attrs: { cx: x1, cy: ay1, r: 14, fill: `url(#${g1})` } });
      parts.push({ key: 'h2', tag: 'circle', group: 'pan', cls: 'fib-anchor-halo', attrs: { cx: x2, cy: ay2, r: 14, fill: `url(#${g2})` } });
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: (d.p1.snapped ? 'fib-anchor snapped' : 'fib-anchor') + eCls, attrs: { cx: x1, cy: ay1, r: v.hoverPart === 'p1' ? 6 : 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: (d.p2.snapped ? 'fib-anchor snapped' : 'fib-anchor') + eCls, attrs: { cx: x2, cy: ay2, r: v.hoverPart === 'p2' ? 6 : 5 } });
    }
    return parts;
  },
};

// ── rect / range box (two diagonal corners; reuses the engine geometry/hit-test, app cosmetics) ───
const rect: RegistryEntry = {
  barExtent: BASE.rect.barExtent, priceExtent: BASE.rect.priceExtent, hitTest: BASE.rect.hitTest, screenSize: BASE.rect.screenSize,
  render(d, ctx) {
    const cos = cosmetics(d, ctx);
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
    const g = boxGeomPart(d, ctx);                   // box family: rect or ellipse (same bbox), the single geometry source
    if (cos.style) g.attrs.style = cos.style;        // colour-ready; the .user-rect CSS supplies the default stroke+fill
    if (cos.dash) g.attrs['stroke-dasharray'] = cos.dash;
    addFire(g.attrs, d);
    const parts: Part[] = [{ key: 'rect', tag: g.tag, group: 'pan', cls: 'user-rect' + cos.stateCls, attrs: g.attrs }];
    // Sentinelle chips (#88): a range armed → top edge (résistance) + bottom edge (support), each its own
    // lifecycle. Chips ride the box's left side at the top/bottom edge y. 'pan' group (the box scrolls).
    if (d._life || d._lifeB) {
      const lx = f1(Math.min(x1, x2)) + 2, topY = f1(Math.min(y1, y2)), botY = f1(Math.max(y1, y2));
      if (d._life) for (const p of sentinelChipParts(d._life, lx, topY, 'pan')) parts.push(p);
      if (d._lifeB) for (const p of sentinelChipParts(d._lifeB, lx, botY, 'pan', 'B')) parts.push(p);
    }
    if (cos.isHover) endpointDeco(parts, d, ctx, f1(x1), f1(y1), f1(x2), f1(y2));   // halos + draggable corner anchors
    return parts;
  },
};

// ── channel / canal (base edge + parallel far edge + faint fill; app cosmetics) ───────────────────
// Edges use 'channel-edge' (NOT 'user-line') so arcade getTrendlines/getHorizontalLines never read a
// channel as walls (mirrors the engine note in types.js). On hover: base anchors p1/p2 (re-aim) + a
// width handle at the far-edge midpoint (the 'width' part). Cosmetics (color/dash/glow/blink) apply to
// both edges; the fill stays a faint CSS default. screenSize threads the engine's spine-length LOD.
const channel: RegistryEntry = {
  barExtent: BASE.channel.barExtent, priceExtent: BASE.channel.priceExtent, hitTest: BASE.channel.hitTest, screenSize: BASE.channel.screenSize,
  render(d, ctx) {
    const cos = cosmetics(d, ctx);
    const x1 = f1(ctx.barToX(d.p1.bar)), x2 = f1(ctx.barToX(d.p2.bar));
    const yA1 = f1(ctx.priceToY(d.p1.price)), yA2 = f1(ctx.priceToY(d.p2.price));
    const yB1 = f1(ctx.priceToY(d.p1.price + d.width)), yB2 = f1(ctx.priceToY(d.p2.price + d.width));
    const parts: Part[] = [
      { key: 'fill', tag: 'polygon', group: 'pan', cls: 'channel-fill' + (cos.isHover ? ' hover' : ''), attrs: { points: `${x1},${yA1} ${x2},${yA2} ${x2},${yB2} ${x1},${yB1}` } },
      { key: 'eA', tag: 'line', group: 'pan', cls: 'channel-edge' + cos.stateCls, attrs: lineAttrs(x1, yA1, x2, yA2, cos, d) },
      { key: 'eB', tag: 'line', group: 'pan', cls: 'channel-edge' + cos.stateCls, attrs: lineAttrs(x1, yB1, x2, yB2, cos, d) },
    ];
    // Sentinelle chips (#88): a band armed → base edge + far edge, each its own lifecycle (parallel obliques).
    // Chips ride each edge's RIGHTMOST anchor (the "now" end), 'pan' group. The lifecycle watches the forward
    // projection; the chip date says WHEN the verdict fired.
    if (d._life || d._lifeB) {
      const rightP2 = d.p2.bar >= d.p1.bar;
      if (d._life) for (const p of sentinelChipParts(d._life, (rightP2 ? x2 : x1) + 6, rightP2 ? yA2 : yA1, 'pan')) parts.push(p);
      if (d._lifeB) for (const p of sentinelChipParts(d._lifeB, (rightP2 ? x2 : x1) + 6, rightP2 ? yB2 : yB1, 'pan', 'B')) parts.push(p);
    }
    if (cos.isHover) {
      endpointDeco(parts, d, ctx, x1, yA1, x2, yA2);   // base anchors p1/p2 (halos + draggable) on the base edge
      const eCls = ctx.view!.eraseMode ? ' erase-hover' : '';   // scene-driven → view present (see cosmetics)
      parts.push({ key: 'wh', tag: 'circle', group: 'pan', cls: 'channel-width-handle' + eCls, attrs: { cx: f1((x1 + x2) / 2), cy: f1((yB1 + yB2) / 2), r: ctx.view!.hoverPart === 'width' ? 6 : 5 } });
    }
    return parts;
  },
};

// ── pen / crayon (freehand polyline; engine geometry/simplification, app cosmetics) ──────────────
// Reuses the engine render (point simplification + path build) and re-skins its single part: class
// 'user-pen' (NOT 'user-line' — arcade walls) + hover/erase/blink/glow + inline stroke color + dash.
// No endpoint anchors on hover (a stroke drags as a whole via the 'path' part).
const pen: RegistryEntry = {
  barExtent: BASE.pen.barExtent, priceExtent: BASE.pen.priceExtent, hitTest: BASE.pen.hitTest, screenSize: BASE.pen.screenSize,
  render(d, ctx) {
    const cos = cosmetics(d, ctx);
    const parts = BASE.pen.render(d, ctx);
    const p = parts[0];
    p.cls = 'user-pen' + (d.style === 'highlighter' ? ' user-pen--hl' : '') + cos.stateCls;   // surligneur = thick translucent (CSS modifier)
    if (cos.style) p.attrs.style = cos.style;
    if (cos.dash) p.attrs['stroke-dasharray'] = cos.dash;
    return parts;
  },
};

// ── loupe / X-Ray (#71) — engine render verbatim + the app's erase-hover tint ─────────────────────
// The whole presentation (band / incrusté / élevé, chip, candles) lives in the engine module; the app
// only tints the grabbable chrome on erase-hover and threads extraClass on the band.
const loupe: RegistryEntry = {
  // engine↔app cull-exemption PARITY: scene.js:75 reads THIS (app) entry's `infinite`, so the wrapper MUST re-declare
  // it — else the kind is bar-culled in the app render path (un-hittable / un-selectable, readout vanishes) while the
  // engine REGISTRY treats it as cull-exempt. The few floating-card kinds always-render; the onScreen gate
  // (cardOnScreen) still hides the readout card once the box leaves the pane. Pinned by the infinite-parity test.
  infinite: true,
  // BASE.loupe (chart-render/drawings/loupe.ts) types its methods over the narrower LoupeLine/LoupeCtx (it
  // re-derives p1/p2 internally), so it is NOT structurally `RegistryEntry` under strictFunctionTypes (param
  // contravariance). It IS one of the engine REGISTRY's drawing kinds though — the same narrow→general bridge
  // render.ts uses for the whole ANNOTATION_REGISTRY (`as unknown as Record<string,RegistryEntry>`). Type-only.
  barExtent: (BASE.loupe as unknown as RegistryEntry).barExtent, priceExtent: (BASE.loupe as unknown as RegistryEntry).priceExtent, hitTest: (BASE.loupe as unknown as RegistryEntry).hitTest, screenSize: (BASE.loupe as unknown as RegistryEntry).screenSize,
  render(d, ctx) {
    const parts = (BASE.loupe as unknown as RegistryEntry).render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    const extra = (v && v.extraClass) || '';
    for (const p of parts) {
      if (eraseHover && (p.key === 'band' || p.key === 'panel' || p.key === 'chipbg')) p.cls += ' erase-hover';   // not the cover: tinting it translucent would bleed the parents through the children
      if (extra && p.key === 'band') p.cls += extra;
    }
    return parts;
  },
};

// ── measure / règle (#12) — engine render verbatim + the app's erase-hover tint ──────────────────
const measure: RegistryEntry = {
  infinite: true,   // engine↔app cull-exemption parity (see loupe) — was MISSING (latent desync, fixed with range3/loupe)
  barExtent: BASE.measure.barExtent, priceExtent: BASE.measure.priceExtent, hitTest: BASE.measure.hitTest, screenSize: BASE.measure.screenSize,
  render(d, ctx) {
    const parts = BASE.measure.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    const extra = (v && v.extraClass) || '';
    for (const p of parts) {
      if (eraseHover && (p.key === 'zone' || p.key === 'box')) p.cls += ' erase-hover';
      if (extra && p.key === 'zone') p.cls += extra;
    }
    return parts;
  },
};

// ── range3 / projection de plage (#49) — engine render verbatim + the app's erase-hover tint ──────
const range3: RegistryEntry = {
  infinite: true,   // engine↔app cull-exemption parity (see loupe)
  barExtent: BASE.range3.barExtent, priceExtent: BASE.range3.priceExtent, hitTest: BASE.range3.hitTest, screenSize: BASE.range3.screenSize,
  render(d, ctx) {
    const parts = BASE.range3.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    const extra = (v && v.extraClass) || '';
    for (const p of parts) {
      if (eraseHover && (p.key === 'fill' || p.key === 'box')) p.cls += ' erase-hover';
      if (extra && p.key === 'fill') p.cls += extra;
    }
    return parts;
  },
};

// ── text label (SVG <text>, data-space sizing → scales with the chart, or px-locked) ─────────────
// Reuses the engine's shared sizing/bbox helpers (one implementation; the bridge hit-test reuses them
// too). Color is a FILL (not stroke) — set inline from d.color. hitTest returns 'line' so a text drags
// through the same MOVE_DRAG (part:'line', kind:'text') path as the other annotations.
const text: RegistryEntry = {
  barExtent: BASE.text.barExtent, priceExtent: BASE.text.priceExtent, screenSize: BASE.text.screenSize,
  lodCell: BASE.text.lodCell, lodBadge: BASE.text.lodBadge,
  render(d, ctx) {
    const v = ctx.view!, isHover = ctx.hoverId === d.id, eraseHover = !!(v.eraseMode && isHover);   // scene-driven → view present (see cosmetics)
    const fs = textFontPx(d, ctx.barToX(1) - ctx.barToX(0)), xr = ctx.barToX(d.bar), yr = ctx.priceToY(d.price);
    const box = textBox(d, xr, yr, fs), x = f1(xr), lines = textLines(d);
    const cls = 'user-text' + (isHover && !eraseHover ? ' hover' : '') + (eraseHover ? ' erase-hover' : '') + (v.extraClass || '')
      + (d.blink ? ' user-line--blink' : '') + (d.glow ? ' user-line--glow' : '');
    const parts: Part[] = [];
    if (d.bg) parts.push({ key: 'bg', tag: 'rect', group: 'pan', cls: 'user-text-bg', attrs: { x: f1(box.x0 - 3), y: f1(box.top - 2), width: f1(box.w + 6), height: f1(box.h + 4), rx: 2, fill: d.bg } });
    const base: Attrs = { 'font-size': f1(fs), 'text-anchor': textAnchor(d) };
    // fill via inline STYLE — beats the .user-text stylesheet fill (a fill ATTR would lose to it). The
    // erase tint must ALSO be inline (a CSS .erase-hover rule can't override an inline style without !important).
    if (eraseHover) base.style = 'fill:rgba(220,70,95,0.98)';
    else if (d.color) base.style = 'fill:' + d.color;
    if (d.bold) base['font-weight'] = '700';
    if (d.italic) base['font-style'] = 'italic';
    for (let i = 0; i < lines.length; i++) {
      parts.push({ key: 'txt' + i, tag: 'text', group: 'pan', cls, attrs: Object.assign({ x, y: f1(yr + i * fs * TEXT_LINE_H) }, base), text: lines[i] });
    }
    // A borderless label needs a visible affordance when hovered/selected — a dashed box that doubles as
    // the grab target's outline (the eraser tints it via erase-hover, mirroring the line/anchor halos).
    if (isHover) parts.push({ key: 'sel', tag: 'rect', group: 'pan', cls: 'user-text-sel' + (eraseHover ? ' erase-hover' : ''), attrs: { x: f1(box.x0 - 3), y: f1(box.top - 2), width: f1(box.w + 6), height: f1(box.h + 4), rx: 2, fill: 'none' } });
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const b = textBox(d, ctx.barToX(d.bar), ctx.priceToY(d.price), textFontPx(d, ctx.barToX(1) - ctx.barToX(0)));
    return (px >= b.x0 - 2 && px <= b.x0 + b.w + 2 && py >= b.top - 2 && py <= b.top + b.h + 2) ? 'line' : null;
  },
};

// ── position (#13/#14) — entry/stop/target box with R:R + risk-% sizing. No app-side cosmetics (a
// structured tool, not a styleable line) → reuse the engine kind verbatim + an erase-hover tint. ──────
const position: RegistryEntry = {
  infinite: true,
  barExtent: BASE.position.barExtent, priceExtent: BASE.position.priceExtent, hitTest: BASE.position.hitTest, screenSize: BASE.position.screenSize,
  render(d, ctx) {
    const parts = BASE.position.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    if (eraseHover) for (const p of parts) if (p.key === 'box' || p.key === 'rew' || p.key === 'rsk') p.cls += ' erase-hover';
    // #89 Plan armé: an armed position (sentinel + _plan) shows its auto-resolution chip at the entry line's right end.
    if (d._plan && Number.isFinite(d.p1.bar) && Number.isFinite(d.p2.bar) && Number.isFinite(d.p1.price)) {
      const rightBar = Math.max(d.p1.bar, d.p2.bar);   // the entry line's TRUE right end (a target dragged left of entry inverts p2.bar < p1.bar → mirror the Sentinelle siblings, never land the chip left of the box)
      for (const p of planChipParts(d._plan, ctx.barToX(rightBar) + 6, ctx.priceToY(d.p1.price), 'pan')) parts.push(p);
    }
    return parts;
  },
};

// ── posladder (#112 Échelle de sorties) — multi-TP exit ladder. Same « structured tool » treatment as
// position (no styleable cosmetics) → reuse the engine kind verbatim + an erase-hover tint. ─────────────
const posladder: RegistryEntry = {
  infinite: true,
  barExtent: BASE.posladder.barExtent, priceExtent: BASE.posladder.priceExtent, hitTest: BASE.posladder.hitTest, screenSize: BASE.posladder.screenSize,
  render(d, ctx) {
    const parts = BASE.posladder.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    if (eraseHover) for (const p of parts) if (p.key === 'box' || p.key === 'rew' || p.key === 'rsk') p.cls += ' erase-hover';
    return parts;
  },
};

// ── qfib (#95 Échelle de retracement empirique, the anti-fib) — a structured stats tool (no styleable
// cosmetics) → reuse the engine kind verbatim + an erase-hover tint on the card / impulse / anchors. ──────
const qfib: RegistryEntry = {
  infinite: true,
  barExtent: BASE.qfib.barExtent, priceExtent: BASE.qfib.priceExtent, hitTest: BASE.qfib.hitTest, screenSize: BASE.qfib.screenSize,
  render(d, ctx) {
    const parts = BASE.qfib.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    if (eraseHover) for (const p of parts) if (p.key === 'box' || p.key === 'imp' || p.key === 'a1' || p.key === 'a2') p.cls += ' erase-hover';
    return parts;
  },
};

// ── nullodds (#94 Cote nulle, the barrier-race tool) — a structured stats tool → reuse the engine kind
// verbatim + an erase-hover tint on the card / levels / anchors. ───────────────────────────────────────────
const nullodds: RegistryEntry = {
  infinite: true,
  barExtent: BASE.nullodds.barExtent, priceExtent: BASE.nullodds.priceExtent, hitTest: BASE.nullodds.hitTest, screenSize: BASE.nullodds.screenSize,
  render(d, ctx) {
    const parts = BASE.nullodds.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    if (eraseHover) for (const p of parts) if (p.key === 'box' || p.key === 'rew' || p.key === 'rsk' || p.key === 'entry' || p.key === 'tgt' || p.key === 'stop' || p.key === 'aE' || p.key === 'aT' || p.key === 'aS') p.cls += ' erase-hover';   // incl. the reward/risk zones (parity with position) — makes the .nullodds-reward/risk.erase-hover CSS live
    return parts;
  },
};

// ── volcone (#97 Cône de volatilité) — a structured stats tool → reuse the engine kind verbatim + an
// erase-hover tint on the card / cone curves / reference marker / anchors. ──────────────────────────────────
const volcone: RegistryEntry = {
  infinite: true,
  barExtent: BASE.volcone.barExtent, priceExtent: BASE.volcone.priceExtent, hitTest: BASE.volcone.hitTest, screenSize: BASE.volcone.screenSize,
  render(d, ctx) {
    const parts = BASE.volcone.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    if (eraseHover) for (const p of parts) if (p.key === 'box' || p.key === 'fill' || p.key === 'axis' || p.key === 'ref' || p.key === 'a1' || p.key === 'a2' || (typeof p.key === 'string' && (p.key.startsWith('ep') || p.key.startsWith('ex') || p.key.startsWith('l')))) p.cls += ' erase-hover';   // l* = the terminal value labels (lP90/lP50/lP10/lExU/lExD)
    return parts;
  },
};

// ── timeruler (#98 Règle des délais) — a structured stats tool → reuse the engine kind verbatim + an
// erase-hover tint on the card / ruler baseline / target level / median ticks / anchors. ────────────────────
const timeruler: RegistryEntry = {
  infinite: true,
  barExtent: BASE.timeruler.barExtent, priceExtent: BASE.timeruler.priceExtent, hitTest: BASE.timeruler.hitTest, screenSize: BASE.timeruler.screenSize,
  render(d, ctx) {
    const parts = BASE.timeruler.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    if (eraseHover) for (const p of parts) if (p.key === 'box' || p.key === 'target' || p.key === 'axis' || p.key === 'mw' || p.key === 'mc' || p.key === 'mcl' || p.key === 'a1' || p.key === 'a2') p.cls += ' erase-hover';
    return parts;
  },
};

// ── levelaudit (#92 Mémoire de niveau) — a structured stats tool → reuse the engine kind verbatim + an
// erase-hover tint on the band fill / both edges / the census card. ──────────────────────────────────────────
const levelaudit: RegistryEntry = {
  infinite: true,
  barExtent: BASE.levelaudit.barExtent, priceExtent: BASE.levelaudit.priceExtent, hitTest: BASE.levelaudit.hitTest, screenSize: BASE.levelaudit.screenSize,
  render(d, ctx) {
    const parts = BASE.levelaudit.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    if (eraseHover) for (const p of parts) if (p.key === 'box' || p.key === 'fill' || p.key === 'eHi' || p.key === 'eLo') p.cls += ' erase-hover';
    return parts;
  },
};

// ── poly / polyligne + triangle (#formes) — engine geometry + the app's stroke cosmetics (color/dash/glow/
// blink) + erase-hover tint on the path AND the vertex handles. Class 'user-poly' (NOT user-line; arcade-safe). ──
const poly: RegistryEntry = {
  barExtent: BASE.poly.barExtent, priceExtent: BASE.poly.priceExtent, hitTest: BASE.poly.hitTest, screenSize: BASE.poly.screenSize,
  render(d, ctx) {
    const cos = cosmetics(d, ctx);
    const parts = BASE.poly.render(d, ctx);   // path part + (on hover/select) the vertex anchors
    const p = parts[0];
    p.cls = 'user-poly' + cos.stateCls;
    if (cos.style) p.attrs.style = cos.style;
    if (cos.dash) p.attrs['stroke-dasharray'] = cos.dash;
    if (ctx.view!.eraseMode && cos.isHover) for (const pt of parts) if (typeof pt.key === 'string' && pt.key[0] === 'v') pt.cls += ' erase-hover';   // tint the vertex handles too; scene-driven → view present (see cosmetics)
    return parts;
  },
};

// ── marker / marqueur + drapeau + plabel + note (#annotations) — engine glyph + glow/blink/erase-hover. The
// lodCell/lodBadge are THREADED (markers STACK → the merge needs them, like hline/text). Class 'user-marker'. ──
const marker: RegistryEntry = {
  barExtent: BASE.marker.barExtent, priceExtent: BASE.marker.priceExtent, hitTest: BASE.marker.hitTest,
  screenSize: BASE.marker.screenSize, lodCell: BASE.marker.lodCell, lodBadge: BASE.marker.lodBadge,
  render(d, ctx) {
    const parts = BASE.marker.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    const extra = (d.glow ? ' user-line--glow' : '') + (d.blink ? ' user-line--blink' : '') + (eraseHover ? ' erase-hover' : '');
    if (extra) for (const p of parts) if (p.key !== 'a' && typeof p.cls === 'string') p.cls += extra;
    return parts;
  },
};

// ── callout / légende (#annotations) — engine bubble+leader+tip + glow/blink/erase-hover. 2 anchors (p1
// cible, p2 bulle) + text (TextSettings). The geometry (extents/screenSize/hitTest) is reused from the engine;
// only render() adds the cosmetic classes. erase-hover/glow/blink tint the bubble/leader/tip but NOT the
// p1/p2 anchor handles (keys 'a1'/'a2'). Class 'callout-*' (NOT user-line → arcade-safe). ──
const callout: RegistryEntry = {
  infinite: true,   // engine↔app cull-exemption parity (see loupe) — was MISSING (latent desync, fixed with range3/measure/loupe)
  barExtent: BASE.callout.barExtent, priceExtent: BASE.callout.priceExtent, hitTest: BASE.callout.hitTest,
  screenSize: BASE.callout.screenSize,
  render(d, ctx) {
    const parts = BASE.callout.render(d, ctx);
    const v = ctx.view, eraseHover = !!(v && v.eraseMode && ctx.hoverId === d.id);
    const extra = (d.glow ? ' user-line--glow' : '') + (d.blink ? ' user-line--blink' : '') + (eraseHover ? ' erase-hover' : '');
    if (extra) for (const p of parts) if (typeof p.key === 'string' && p.key[0] !== 'a' && typeof p.cls === 'string') p.cls += extra;   // skip the p1/p2 anchor handles ('a1'/'a2')
    return parts;
  },
};

// DP-3 P5 — the P&F count/45° kinds: the ENGINE leaf owns the geometry (state class + handle anchors via
// ctx); the app registry adds the ERASE state, exactly as every sibling does. hover and erase-hover are
// MUTUALLY EXCLUSIVE (cosmetics() makes them so for every other kind): under the armed eraser the drawing
// must read « about to be destroyed » (ruby stroke, no move-cursor), never « drag me » (sky, thickened,
// cursor:move) on the very object the next click deletes — and `.user-line.hover` is declared AFTER
// `.user-line.erase-hover` at equal specificity, so a blind append would keep winning.
const eraseState = (base: RegistryEntry): RegistryEntry => ({
  barExtent: base.barExtent, priceExtent: base.priceExtent, hitTest: base.hitTest, screenSize: base.screenSize,
  render(d, ctx) {
    const parts = base.render(d, ctx);
    const v = ctx.view;
    if (!(v && v.eraseMode && ctx.hoverId === d.id)) return parts;
    for (const p of parts) {
      const cls = (p.cls || '').split(/\s+/).filter((c) => c && c !== 'hover');   // drop the drag affordance
      cls.push('erase-hover');
      p.cls = cls.join(' ');
    }
    return parts;
  },
});
const pfcount: RegistryEntry = eraseState(BASE.pfcount);
const pftrend: RegistryEntry = eraseState(BASE.pftrend);

export const ANNOTATION_REGISTRY = { trendline, hline, vline, fib, text, rect, channel, pen, loupe, measure, range3, position, posladder, qfib, nullodds, volcone, timeruler, levelaudit, poly, marker, callout, pfcount, pftrend };
