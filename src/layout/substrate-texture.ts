// src/layout/substrate-texture.ts — the worker-side capture-texture STATION for the chrome
// compositor (P-LM palier 3 GPU flank · L2 · T1; spec §5.4/§7/§16 + SKIN-LAB-REPORT H3 riders).
//
// The skin composites captured pane content as rigid boxes sampled from GPU textures (§5.2
// captured mode). This module is the station those textures live in: it receives decoded
// capture payloads (ImageBitmap-shaped, transferred across the worker boundary by the
// 'comp/capture-in' message), allocates BUCKET-pooled rgba8unorm textures, uploads full frames
// or damage subrects, and hands the compositor `{texture, boxes, dims}` by texId. It owns NO
// policy: capture lifetime belongs to the sealed main-side capture controller (LRU ~6 / 64 MB /
// hysteresis — capture-replay.ts §16); the station is its slave store plus a bounded free-list
// that absorbs same-bucket churn (drop → re-capture never re-allocates in steady state).
//
// Contract decisions this module pins:
//  · T1 PURITY SEAM: the GPU arrives as an injected `StationGpu<T>` (three ops); the real
//    implementation bakes format `rgba8unorm` + usage TEXTURE_BINDING|COPY_DST|RENDER_ATTACHMENT
//    (the last is MANDATORY — copyExternalImageToTexture renders the premultiply/colorspace
//    conversion internally; without it the copy silently validation-fails and the texture stays
//    zero, the L2 harness trap) and — the §16 chain — `premultipliedAlpha: true` +
//    `colorSpace: 'srgb'` on the copy. Node tests drive a fake; the headed l2-premultiply spec
//    proves the real chain byte-against the sealed
//    `premultiply()` reference.
//  · texId IS THE KEY (minted main-side, fresh per rasterize — the sealed controller's
//    torn-texture kill): a FULL payload on an unknown texId creates/reuses; a FULL on a live
//    texId overwrites (same bucket) or migrates (old texture to the free-list first — never a
//    leak, never a double-destroy); a DIRTY payload targets a live texId ONLY.
//  · DIRTY IS TEXEL-SPACE, PRE-RESOLVED: the client crops the bitmap to exactly the damage
//    rect and sends texel coordinates — the station does ZERO scale math. Any violation
//    (unknown/mismatched target, out-of-bounds rect, bitmap↔rect dims drift) REFUSES the
//    payload with a warn code; wrong damage must never under- or mis-paint (§5.4 doctrine:
//    the advisory optimizes, never gates).
//  · EVERY PAYLOAD IS CLOSED: transferred bitmaps pin memory until close(); every accept,
//    refuse and replace path closes exactly once (fuzz-asserted).
//  · FREE-LIST: per-bucket stacks under ONE global byte cap (default = the §16 live budget,
//    64 MiB — review L2-F1: the sealed controller SWAPS captures as [capture-in fresh texId →
//    capture-drop old], so every pane in steady recapture keeps ONE parked partner per bucket;
//    a smaller cap makes Σ(distinct buckets of concurrently-recapturing panes) overflow and the
//    FIFO evicts exactly the partner the next cycle needs → zero reuse, multi-MiB createTexture
//    churn DURING interaction. Parked VRAM is returned at rest by 'comp/pool-flush' — the
//    hysteresis lever the client exposes as poolFlush()), evicting the OLDEST-FREED texture
//    first (plain FIFO across buckets — recency of freeing, not of use: the station sees
//    allocation churn, not sampling). flush() destroys live + free (the 'comp/pool-flush' /
//    device-loss path — after a GPUDevice loss the handles are dead anyway).
//  · ACCOUNTING IS EXACT: heldBytes/freeBytes derive from the same `bucketBytes` arithmetic
//    the sealed controller budgets with; created == live + free + destroyed is the fuzz
//    oracle. Methods are TOTAL (unknown texId no-ops — a drop can legitimately race a flush).

import type { CaptureRect, MeasuredBox } from './capture-geometry.ts';
import { bucketBytes, DEFAULT_MAX_BYTES } from './capture-geometry.ts';

// ── Injected seams (structural — the real worker satisfies these) ─────────────────────────────

/** The transferred payload — satisfied by ImageBitmap (width/height/close). */
export interface BitmapLike {
  readonly width: number;
  readonly height: number;
  close(): void;
}

/** The three GPU ops the station needs, over an opaque texture handle T. The real
 *  implementation (worker entry, T2) closes over the shared GPUDevice and bakes:
 *  createTexture → rgba8unorm, usage TEXTURE_BINDING|COPY_DST|RENDER_ATTACHMENT (RENDER_ATTACHMENT
 *  is MANDATORY — the copy renders the conversion internally; omit it and the texture stays zero),
 *  size [bucketW, bucketH]; copyExternalImage → queue.copyExternalImageToTexture({source,
 *  origin:srcOrigin}, {texture, origin:dstOrigin, premultipliedAlpha: true, colorSpace: 'srgb'},
 *  [w, h]). */
export interface StationGpu<T> {
  createTexture(bucketW: number, bucketH: number, label: string): T;
  copyExternalImage(
    src: { source: BitmapLike; origin: { x: number; y: number } },
    dst: { texture: T; origin: { x: number; y: number } },
    w: number, h: number,
  ): void;
  destroyTexture(tex: T): void;
}

// ── Protocol payload & station surface ─────────────────────────────────────────────────────────

/** One 'comp/capture-in' payload, already off the wire. `dirty` null = full frame (bitmap is
 *  texW×texH); non-null = damage subrect in TEXEL space (bitmap is dirty.w×dirty.h, the client
 *  cropped it — capture-replay.ts RasterRequest resolved geometry identity main-side). */
export interface CaptureIn {
  readonly paneId: string;
  readonly texId: number;
  /** Payload texels (ceil(dev·scale), ≥ 1) — capture-replay RasterRequest dims verbatim. */
  readonly texW: number;
  readonly texH: number;
  /** 64-grain alloc dims (§16 pool policy, computed main-side by the sealed poolBucket). */
  readonly bucketW: number;
  readonly bucketH: number;
  /** §16 long-side cap scale ≤ 1 the snapshot was painted under. */
  readonly scale: number;
  /** Unscaled snapshot device dims (box rects are in THIS space; texels = dev·scale). */
  readonly wDev: number;
  readonly hDev: number;
  /** §5.2 rigid content boxes of the snapshot — cached here so skin-frames carry deltas only. */
  readonly boxes: readonly MeasuredBox[];
  readonly dirty: CaptureRect | null;
  readonly bitmap: BitmapLike;
}

/** What the compositor reads back per texId at draw time. */
export interface StationEntry<T> {
  readonly texture: T;
  readonly texW: number;
  readonly texH: number;
  readonly bucketW: number;
  readonly bucketH: number;
  readonly scale: number;
  readonly wDev: number;
  readonly hDev: number;
  readonly boxes: readonly MeasuredBox[];
  readonly paneId: string;
}

/** Refusal diagnostics — telemetry seam, never control flow (the station already reacted). */
export type StationWarn =
  | 'bad-dims'              // texW/texH ≤ 0 or payload exceeds its own bucket
  | 'bitmap-dims-mismatch'  // full payload whose bitmap ≠ texW×texH
  | 'dirty-unknown-tex'     // damage aimed at a texId the station does not hold
  | 'dirty-target-mismatch' // damage whose texW/texH/bucket differ from the live entry
  | 'dirty-out-of-bounds'   // damage rect escapes [0,texW]×[0,texH] or is degenerate
  | 'dirty-bitmap-mismatch';// damage whose bitmap ≠ dirty.w×dirty.h

export interface TextureStation<T> {
  /** Ingest one payload. Returns true when pixels landed (full or subrect), false on refusal
   *  (warn emitted). The bitmap is closed on EVERY path. */
  captureIn(msg: CaptureIn): boolean;
  get(texId: number): StationEntry<T> | null;
  /** Release a texId: entry leaves the live map, its texture parks in the free-list (bounded;
   *  oldest-freed evicted-destroyed beyond the cap). Unknown texId = no-op. */
  drop(texId: number): void;
  /** Destroy everything (live + free) — 'comp/pool-flush' and the device-loss reaction. */
  flush(): void;
  /** Live capture bytes, bucket arithmetic (mirrors the controller's budget view). */
  heldBytes(): number;
  /** Parked free-list bytes (≤ the cap). */
  freeBytes(): number;
  /** Live entry count. */
  count(): number;
}

export interface StationOptions {
  /** Global free-list byte cap (default = the §16 live budget, 64 MiB — see the FREE-LIST
   *  header note: undersizing it defeats the swap-order reuse and churns VRAM mid-interaction).
   *  0 = free-list disabled (drop destroys). */
  readonly freeBytesCap?: number;
  onWarn?(code: StationWarn, texId: number): void;
}

export const DEFAULT_FREE_BYTES_CAP = DEFAULT_MAX_BYTES;   // review L2-F1: aligned to the §16 live budget (was 16 MiB — 4× under)

// ── The station ────────────────────────────────────────────────────────────────────────────────

interface FreeTex<T> { readonly texture: T; readonly bucketW: number; readonly bucketH: number }

export function createTextureStation<T>(gpu: StationGpu<T>, opts: StationOptions = {}): TextureStation<T> {
  const cap = opts.freeBytesCap ?? DEFAULT_FREE_BYTES_CAP;
  const warn = opts.onWarn ?? (() => {});
  const live = new Map<number, StationEntry<T>>();
  const free: FreeTex<T>[] = [];   // FIFO by freeing time (index 0 = oldest-freed = first evicted)
  let freeTotal = 0;
  let heldTotal = 0;

  const bucketKeyMatch = (f: FreeTex<T>, bw: number, bh: number) => f.bucketW === bw && f.bucketH === bh;

  /** Park a texture in the free-list, then evict-destroy oldest-freed past the cap. */
  function park(texture: T, bw: number, bh: number): void {
    free.push({ texture, bucketW: bw, bucketH: bh });
    freeTotal += bucketBytes(bw, bh);
    while (freeTotal > cap && free.length > 0) {
      const oldest = free.shift() as FreeTex<T>;
      freeTotal -= bucketBytes(oldest.bucketW, oldest.bucketH);
      gpu.destroyTexture(oldest.texture);
    }
  }

  /** Same-bucket free texture (most-recently-freed first — warmest) or a fresh allocation. */
  function acquire(bw: number, bh: number, paneId: string): T {
    for (let i = free.length - 1; i >= 0; i--) {
      const f = free[i];
      if (bucketKeyMatch(f, bw, bh)) {
        free.splice(i, 1);
        freeTotal -= bucketBytes(bw, bh);
        return f.texture;
      }
    }
    return gpu.createTexture(bw, bh, `comp-cap:${bw}x${bh}:${paneId}`);
  }

  function refuse(code: StationWarn, msg: CaptureIn): false {
    msg.bitmap.close();
    warn(code, msg.texId);
    return false;
  }

  return {
    captureIn(msg) {
      const { texId, texW, texH, bucketW, bucketH, dirty, bitmap } = msg;
      if (!(texW > 0) || !(texH > 0) || texW > bucketW || texH > bucketH) return refuse('bad-dims', msg);

      if (dirty !== null) {
        // ── damage subrect into a LIVE texture — texel space, pre-resolved by the client ──
        const cur = live.get(texId);
        if (!cur) return refuse('dirty-unknown-tex', msg);
        if (cur.texW !== texW || cur.texH !== texH || cur.bucketW !== bucketW || cur.bucketH !== bucketH) {
          return refuse('dirty-target-mismatch', msg);
        }
        if (!(dirty.w > 0) || !(dirty.h > 0) || dirty.x < 0 || dirty.y < 0
          || dirty.x + dirty.w > texW || dirty.y + dirty.h > texH) {
          return refuse('dirty-out-of-bounds', msg);
        }
        if (bitmap.width !== dirty.w || bitmap.height !== dirty.h) return refuse('dirty-bitmap-mismatch', msg);
        gpu.copyExternalImage(
          { source: bitmap, origin: { x: 0, y: 0 } },
          { texture: cur.texture, origin: { x: dirty.x, y: dirty.y } },
          dirty.w, dirty.h,
        );
        bitmap.close();
        // geometry is identical by contract — refresh the CONTENT metadata (boxes may move)
        live.set(texId, { ...cur, scale: msg.scale, wDev: msg.wDev, hDev: msg.hDev, boxes: msg.boxes, paneId: msg.paneId });
        return true;
      }

      // ── full frame ──
      if (bitmap.width !== texW || bitmap.height !== texH) return refuse('bitmap-dims-mismatch', msg);
      const prev = live.get(texId);
      let texture: T;
      if (prev && prev.bucketW === bucketW && prev.bucketH === bucketH) {
        texture = prev.texture;                       // overwrite in place — same allocation
      } else {
        if (prev) {                                   // bucket migration: park the old FIRST (no leak)
          heldTotal -= bucketBytes(prev.bucketW, prev.bucketH);
          park(prev.texture, prev.bucketW, prev.bucketH);
        }
        texture = acquire(bucketW, bucketH, msg.paneId);
        heldTotal += bucketBytes(bucketW, bucketH);
      }
      gpu.copyExternalImage(
        { source: bitmap, origin: { x: 0, y: 0 } },
        { texture, origin: { x: 0, y: 0 } },
        texW, texH,
      );
      bitmap.close();
      live.set(texId, {
        texture, texW, texH, bucketW, bucketH,
        scale: msg.scale, wDev: msg.wDev, hDev: msg.hDev, boxes: msg.boxes, paneId: msg.paneId,
      });
      return true;
    },

    get: (texId) => live.get(texId) ?? null,

    drop(texId) {
      const cur = live.get(texId);
      if (!cur) return;
      live.delete(texId);
      heldTotal -= bucketBytes(cur.bucketW, cur.bucketH);
      park(cur.texture, cur.bucketW, cur.bucketH);
    },

    flush() {
      for (const e of live.values()) gpu.destroyTexture(e.texture);
      live.clear();
      heldTotal = 0;
      for (const f of free) gpu.destroyTexture(f.texture);
      free.length = 0;
      freeTotal = 0;
    },

    heldBytes: () => heldTotal,
    freeBytes: () => freeTotal,
    count: () => live.size,
  };
}
