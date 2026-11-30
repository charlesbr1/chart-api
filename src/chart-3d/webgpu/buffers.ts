// src/chart-3d/webgpu/buffers.ts — GPU buffer helpers, all LEAK-SAFE (every grow destroys the old buffer; every
// helper exposes destroy()). Three kinds (design §1c, §4):
//
//  • GrowBuffer — a persistent, grow-only buffer for the CACHED streams (candle instances + the 6 overlay
//    families) written ≤ once per NORMAL frame. write-if-dirty maps the WebGL bufferSubData/bufferData reuse
//    win onto WebGPU writeBuffer; on grow the old buffer is destroyed before the bigger one is made.
//
//  • UniformArena — a per-frame BUMP allocator of 256-byte (minUniformBufferOffsetAlignment-safe) blocks, bound
//    by DYNAMIC OFFSET. Each draw/range gets a FRESH block, so the "all writeBuffers land before any draw runs"
//    WebGPU rule can't alias two draws (design §1c). Grows ONLY at reset() (a safe point between frames, before
//    any draw of the new frame references it), firing onGrow so the renderer rebuilds the (single) bind group.
//
//  • VertexArena — the same bump idea for VERTEX data, used in MORPH frames (where draw()+drawFading() and a
//    family's src+tgt packs each upload to distinct memory in one frame). No bind group → no onGrow needed;
//    setVertexBuffer takes the offset directly (4-byte aligned).

const align = (n: number, a: number): number => (n + (a - 1)) & ~(a - 1);
const UNIFORM_BLOCK = 256;   // a multiple of every possible minUniformBufferOffsetAlignment (32/64/128/256)

/** A persistent grow-only GPU buffer. */
interface GrowBuffer { readonly buffer: GPUBuffer; ensure(bytes: number): GPUBuffer; write(f32: Float32Array<ArrayBuffer>, floatCount: number): GPUBuffer; writeRange(f32: Float32Array<ArrayBuffer>, firstFloat: number, floatCount: number): GPUBuffer; destroy(): void; }
/** Per-frame uniform bump arena (dynamic-offset blocks). Set `.onGrow` to rebuild the bind group.
 *  DP-4 STAGING: push() copies into a CPU scratch; flush() lands the whole frame's blocks in ONE
 *  writeBuffer (call it at endFrame, BEFORE submit — queue-ordered writes are visible to the submission). */
interface UniformArena { readonly blockSize: number; readonly buffer: GPUBuffer; onGrow: (b: GPUBuffer) => void; reset(): void; push(f32: Float32Array<ArrayBuffer>, floatCount: number): number; pokeU32(blockByteOff: number, floatIndex: number, bits: number): void; flush(): void; destroy(): void; }
/** Per-frame vertex bump arena (MORPH frames). */
interface VertexArena { readonly buffer: GPUBuffer; reset(): void; push(f32: Float32Array<ArrayBuffer>, floatCount: number): number; destroy(): void; }

/** A persistent grow-only GPU buffer. usage = GPUBufferUsage flags. */
export function makeGrowBuffer(device: GPUDevice, initialBytes: number, usage: GPUBufferUsageFlags, label?: string): GrowBuffer {
  let cap = Math.max(16, align(initialBytes, 4));
  let buf = device.createBuffer({ size: cap, usage, label });
  return {
    get buffer() { return buf; },
    /** Ensure capacity ≥ bytes (grow = destroy old + create bigger). Returns the (possibly new) buffer. */
    ensure(bytes) {
      const need = align(bytes, 4);
      if (need > cap) { buf.destroy(); cap = need; buf = device.createBuffer({ size: cap, usage, label }); }
      return buf;
    },
    /** Upload `floatCount` floats from `f32` at byte 0 (grows first). */
    write(f32, floatCount) {
      this.ensure(floatCount * 4);
      device.queue.writeBuffer(buf, 0, f32, 0, floatCount);
      return buf;
    },
    /** Partial sub-range upload: write f32[firstFloat .. firstFloat+floatCount] to the SAME byte offset
     *  (firstFloat·4) — the rest of the buffer is left untouched (a live-tick O(1) tail-rewrite, the WebGPU
     *  writeBuffer analog of bufferSubData). The CALLER guarantees the buffer already holds the rest at this
     *  size (no grow): the live tick reuses last.count, sized by the prior full write. Does NOT grow. */
    writeRange(f32, firstFloat, floatCount) {
      device.queue.writeBuffer(buf, firstFloat * 4, f32, firstFloat, floatCount);
      return buf;
    },
    destroy() { if (buf) { buf.destroy(); buf = null as any; } },
  };
}

/**
 * Per-frame uniform bump arena (dynamic-offset blocks). Set `.onGrow` to a fn(newBuffer) that rebuilds the
 * dynamic-offset bind group.
 */
export function makeUniformArena(device: GPUDevice, label?: string): UniformArena {
  const usage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;
  let capBlocks = 64;                                  // 16 KB initial — grows on demand (mid-frame-SAFE, below)
  let buf = device.createBuffer({ size: capBlocks * UNIFORM_BLOCK, usage, label });
  let head = 0;
  // DP-4 STAGING: push() lands blocks in this CPU scratch; ONE writeBuffer per frame flushes [0 .. head)
  // at endFrame (before submit). Measured on Dawn/Metal: 16 separate ≤256 B writeBuffer ≈ 30 µs vs ONE
  // coalesced write ≈ 2.3 µs — the per-call JS→native crossing dominates, not the bytes. Byte-identity:
  // the flush writes the SAME bytes to the SAME offsets the draws' dynamic offsets read; a block's tail
  // beyond its pushed floatCount is scratch residue the shaders never read (each draw pushes exactly its
  // WGSL struct's floats — the oracle's two-run byte-identity discipline re-proves this every run).
  let stage = new Float32Array(capBlocks * (UNIFORM_BLOCK / 4));
  let stageU32 = new Uint32Array(stage.buffer);   // T7.e #8 — alias u32 du scratch (pokeU32 : bits EXACTS, jamais un hop number)
  // Buffers a mid-frame grow replaced — kept ALIVE until the next reset(): draws ALREADY recorded against them
  // this frame may still be pending at submit, so destroying now would be a use-after-free.
  let retired: GPUBuffer[] = [];
  let onGrow: ((b: GPUBuffer) => void) | null = null;
  /** Land the staged prefix into `buf` (one queue write). Safe anywhere before submit; no-op when empty. */
  function flush() {
    if (head > 0) device.queue.writeBuffer(buf, 0, stage, 0, head * (UNIFORM_BLOCK / 4));
  }
  // SAFE mid-frame grow: FLUSH the staged blocks into the old buffer FIRST (draws recorded before the grow
  // keep their still-alive old bind group → old buffer — its bytes must land; queue writes are ordered
  // before the frame's submit either way), then RETIRE (don't destroy) it, allocate a bigger buffer + a
  // bigger scratch, and fire onGrow so the renderer rebinds. Draws AFTER the grow use the new pair; both
  // generations survive to submit. The retired buffer frees at reset.
  function grow() {
    flush();
    retired.push(buf); capBlocks *= 2;
    buf = device.createBuffer({ size: capBlocks * UNIFORM_BLOCK, usage, label });
    stage = new Float32Array(capBlocks * (UNIFORM_BLOCK / 4));
    stageU32 = new Uint32Array(stage.buffer);
    head = 0;
    if (onGrow) onGrow(buf);
  }
  return {
    blockSize: UNIFORM_BLOCK,
    get buffer() { return buf; },
    set onGrow(fn: (b: GPUBuffer) => void) { onGrow = fn; },
    /** Start a frame: free the buffers a PRIOR frame's grow retired (that frame's submit is done → safe), rewind. */
    reset() { for (const b of retired) b.destroy(); retired = []; head = 0; },
    /** Stage `floatCount` floats into a fresh block; returns its BYTE offset (a multiple of UNIFORM_BLOCK). */
    push(f32, floatCount) {
      if (head >= capBlocks) grow();
      const off = head * UNIFORM_BLOCK;
      const base = head * (UNIFORM_BLOCK / 4);
      for (let i = 0; i < floatCount; i++) stage[base + i] = f32[i];   // exact floatCount stores (the old writeBuffer's semantics), zero per-draw allocation (no subarray view)
      head++;
      return off;
    },
    /** T7.e #8 — écrit des BITS u32 EXACTS dans un block DÉJÀ pushé (couleurs colorMix →
     * p0.z/w réinterprétées f32) : un aller-retour par élément f32 (block[i] = number JS)
     * canonicaliserait un pattern NaN (p.ex. bleu opaque 0xFFFF0000 — payload PERDU sur
     * les moteurs à NaN-boxing, JSC). À appeler entre le push du block et le flush de la
     * frame (le poke vise le scratch COURANT — un grow ne survient qu'à un push ultérieur). */
    pokeU32(blockByteOff, floatIndex, bits) {
      stageU32[(blockByteOff >>> 2) + floatIndex] = bits >>> 0;
    },
    flush,
    destroy() { for (const b of retired) b.destroy(); retired = []; if (buf) { buf.destroy(); buf = null as any; } },
  };
}

/**
 * Per-frame vertex bump arena (MORPH frames). Offsets are 4-byte aligned (setVertexBuffer requirement).
 * Grows only at reset() (between frames).
 */
export function makeVertexArena(device: GPUDevice, label?: string): VertexArena {
  const usage = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST;
  let cap = 1 << 16;                                   // 64 KB initial; grows on demand (mid-frame-SAFE, below)
  let buf = device.createBuffer({ size: cap, usage, label });
  let head = 0;
  let retired: GPUBuffer[] = [];          // old buffers kept alive until reset() (see UniformArena)
  // SAFE mid-frame grow: retire the old buffer (its already-recorded setVertexBuffer draws still reference it),
  // make one big enough for THIS push; both survive to submit; the retired buffer frees at the next reset().
  function grow(minBytes: number) { retired.push(buf); do { cap *= 2; } while (cap < minBytes); buf = device.createBuffer({ size: cap, usage, label }); head = 0; }
  return {
    get buffer() { return buf; },
    reset() { for (const b of retired) b.destroy(); retired = []; head = 0; },
    /** Write `floatCount` floats at the next 4-aligned offset; returns that byte offset (for setVertexBuffer). */
    push(f32, floatCount) {
      const bytes = floatCount * 4;
      if (head + bytes > cap) grow(bytes);
      const off = head;
      device.queue.writeBuffer(buf, off, f32, 0, floatCount);
      head = align(off + bytes, 4);
      return off;
    },
    destroy() { for (const b of retired) b.destroy(); retired = []; if (buf) { buf.destroy(); buf = null as any; } },
  };
}
