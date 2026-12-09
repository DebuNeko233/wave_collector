/**
 * NV6200A/AV Beam Monitor CRT display: X Disp + Y Disp + TTL(B).
 * The TTL output is UNVERIFIED. Never silently infer polarity or draw retrace.
 * Operates on display-only decimated samples. Stored acquisition is untouched.
 */
import type { InjectorConfig } from '../../shared/injectorConfig'
export type { InjectorConfig, TtlMode, DebugCandidate, CtrBackground } from '../../shared/injectorConfig'
export const injectorDefaults: InjectorConfig = {
  xChannel: 0, yChannel: 1, ttlChannel: 2,
  ttlMode: 'unverified', ttlThresholdV: 0, ttlDelaySamples: 0,
  debugCandidate: 'none', centerXV: 0, centerYV: 0,
  pixelsPerVX: 160, pixelsPerVY: 160, invertX: false, invertY: false,
  persistenceSeconds: 2.5, pointSizePx: 1, brightness: 1.2, background: 'dark'
}
export type Visibility = 'visible' | 'hidden' | 'unverified'
export function ttlVisibility(ttl: number | null | undefined, config: InjectorConfig): Visibility {
  // No asserted display without a checked polarity. Candidate preview is explicitly diagnostic.
  const candidate = config.ttlMode === 'unverified' ? config.debugCandidate :
    config.ttlMode === 'sync_pulse' ? 'none' :
    config.ttlMode === 'active_high' ? 'high' : 'low'
  if (candidate === 'none') return 'unverified'
  if (candidate === 'raw') return 'visible'
  if (typeof ttl !== 'number' || !Number.isFinite(ttl)) return 'unverified'
  const high = ttl >= config.ttlThresholdV
  return (candidate === 'high' ? high : !high) ? 'visible' : 'hidden'
}
export function toPixel(x: number, y: number, config: InjectorConfig, width: number, height: number) {
  return {
    px: width / 2 + (config.invertX ? -1 : 1) * (x - config.centerXV) * config.pixelsPerVX,
    py: height / 2 - (config.invertY ? -1 : 1) * (y - config.centerYV) * config.pixelsPerVY
  }
}
export interface InjectorStats {
  totalPreview: number
  visiblePreview: number
  blankedPreview: number
  unknownPreview: number
  outOfRange: number
  invalid: number
  clippedSamples: number
  saturatedHits: number
}
/**
 * Bounded persistence raster. No DOM point objects, no moving normalization.
 * Max raster 960x640 (2.35MB float density + 2.35MB ImageData), decays on paint.
 */
export class InjectorCRT {
  private width = 0
  private height = 0
  private grid = new Float32Array(0)
  private offscreen: HTMLCanvasElement | null = null
  private image: ImageData | null = null
  private pending: number[] = [] // paired raw X/Y, capped to 8192 incoming points
  private lastPaint = 0
  private densityMode = false
  private lastProcessed = 0
  readonly stats: InjectorStats = {
    totalPreview: 0, visiblePreview: 0, blankedPreview: 0,
    unknownPreview: 0, outOfRange: 0, invalid: 0, clippedSamples: 0, saturatedHits: 0
  }
  reset() {
    this.grid.fill(0)
    this.pending.length = 0
    this.lastPaint = 0
    this.densityMode = false
    this.lastProcessed = 0
    for (const key of Object.keys(this.stats) as (keyof InjectorStats)[]) this.stats[key] = 0
  }
  ingest(samples: number[][] | undefined, ttlAligned: Array<number | null> | undefined,
         channels: number[], config: InjectorConfig) {
    if (!Array.isArray(samples)) return
    const xi = channels.indexOf(config.xChannel)
    const yi = channels.indexOf(config.yChannel)
    const ti = channels.indexOf(config.ttlChannel)
    // Raw debug is permitted without TTL; gated modes always need an actual TTL sample.
    const allowRaw = config.ttlMode === 'unverified' && config.debugCandidate === 'raw'
    if (xi < 0 || yi < 0 || (ti < 0 && !allowRaw) ||
        xi === yi || (ti >= 0 && (xi === ti || yi === ti))) return
    const limit = Math.min(samples.length, 512)
    for (let i = 0; i < limit; i++) {
      const sample = samples[i]
      if (!sample || sample.length !== channels.length) { this.stats.invalid++; continue }
      const x = sample[xi], y = sample[yi]
      if (!Number.isFinite(x) || !Number.isFinite(y)) { this.stats.invalid++; continue }
      this.stats.totalPreview++
      // TTL is captured on an analog channel. A separate C++ preview value is
      // fetched at sample_index + configured offset, before display decimation.
      // With 0 offset, existing synchronized samples also suffice for replay.
      const ttl = ttlAligned ? ttlAligned[i] : sample[ti]
      const visibility = ttlVisibility(ttl, config)
      if (visibility === 'hidden') { this.stats.blankedPreview++; continue }
      if (visibility === 'unverified') { this.stats.unknownPreview++; continue }
      this.stats.visiblePreview++
      if (this.pending.length >= 8192 * 2) {
        this.pending.splice(0, 2048 * 2)
        this.stats.clippedSamples += 2048
      }
      this.pending.push(x, y)
    }
  }
  /** Lossless transport of spatial bins; all source frames were scanned on C++ worker. */
  ingestDensity(event: {
    width?: number, height?: number, encoding?: string, data?: string,
    processed?: number, visible?: number, blanked?: number, unknown?: number,
    invalid?: number, out_of_range?: number, saturated_hits?: number,
    display_dropped_frames?: number
  }, cfg: InjectorConfig) {
    const w = event.width ?? 0, h = event.height ?? 0
    if (!Number.isInteger(w) || !Number.isInteger(h) ||
        w < 160 || w > 960 || h < 160 || h > 640 ||
        typeof event.data !== 'string') return false
    if (!this.densityMode || w !== this.width || h !== this.height) {
      this.densityMode = true
      this.width = w
      this.height = h
      this.grid = new Float32Array(w * h)
      this.offscreen = document.createElement('canvas')
      this.offscreen.width = w
      this.offscreen.height = h
      this.image = this.offscreen.getContext('2d')?.createImageData(w, h) ?? null
      this.pending.length = 0
      this.lastPaint = 0
    }
    const processed = event.processed ?? 0
    if (processed < this.lastProcessed) return false
    this.decay(cfg)
    this.lastProcessed = processed
    const bytes = atob(event.data)
    const increment = (index: number, count: number) => {
      if (!count) return
      const glow = Math.log1p(count) * 0.38
      this.grid[index] = Math.min(5, this.grid[index] + glow)
    }
    if (event.encoding === 'sparse_u32_u16') {
      if (bytes.length % 6 !== 0) return false
      for (let i = 0; i < bytes.length; i += 6) {
        const index = (bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8) |
          (bytes.charCodeAt(i + 2) << 16) |
          ((bytes.charCodeAt(i + 3) << 24) >>> 0)) >>> 0
        if (index >= this.grid.length) return false
        const count = bytes.charCodeAt(i + 4) | (bytes.charCodeAt(i + 5) << 8)
        increment(index, count)
      }
    } else if (event.encoding === 'dense_u16') {
      if (bytes.length !== this.grid.length * 2) return false
      for (let i = 0; i < this.grid.length; i++) {
        increment(i, bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8))
      }
    } else return false
    this.stats.totalPreview = processed
    this.stats.visiblePreview = event.visible ?? 0
    this.stats.blankedPreview = event.blanked ?? 0
    this.stats.unknownPreview = event.unknown ?? 0
    this.stats.outOfRange = event.out_of_range ?? 0
    this.stats.invalid = event.invalid ?? 0
    this.stats.clippedSamples = event.display_dropped_frames ?? 0
    this.stats.saturatedHits = event.saturated_hits ?? 0
    return true
  }
  private decay(cfg: InjectorConfig, now = performance.now()) {
    const dt = this.lastPaint ? Math.max(0, (now - this.lastPaint) / 1000) : 0
    this.lastPaint = now
    const factor = Math.exp(-dt / Math.max(0.08, cfg.persistenceSeconds))
    for (let i = 0; i < this.grid.length; i++) this.grid[i] *= factor
  }
  private fit(width: number, height: number) {
    const w = Math.max(1, Math.min(960, Math.floor(width)))
    const h = Math.max(1, Math.min(640, Math.floor(height)))
    if (w === this.width && h === this.height) return
    this.width = w; this.height = h
    this.grid = new Float32Array(w * h)
    this.offscreen = document.createElement('canvas')
    this.offscreen.width = w; this.offscreen.height = h
    this.image = this.offscreen.getContext('2d')?.createImageData(w, h) ?? null
    // Preserve new sample points queued before the very first canvas paint.
    this.lastPaint = 0
  }
  paint(ctx: CanvasRenderingContext2D, width: number, height: number, cfg: InjectorConfig, now = performance.now()) {
    if (!this.densityMode) this.fit(width, height)
    if (!this.offscreen || !this.image) return
    this.decay(cfg, now)
    const scaleX = this.width / Math.max(1, width)
    const scaleY = this.height / Math.max(1, height)
    const radius = Math.max(0, Math.min(2, Math.round(cfg.pointSizePx / 2)))
    for (let i = 0; !this.densityMode && i < this.pending.length; i += 2) {
      const p = toPixel(this.pending[i], this.pending[i + 1], cfg, width, height)
      if (p.px < 0 || p.px >= width || p.py < 0 || p.py >= height) {
        this.stats.outOfRange++; continue
      }
      const x = Math.floor(p.px * scaleX), y = Math.floor(p.py * scaleY)
      for (let dy = -radius; dy <= radius; dy++) {
        const yy = y + dy
        if (yy < 0 || yy >= this.height) continue
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = x + dx
          if (xx < 0 || xx >= this.width) continue
          const j = yy * this.width + xx
          this.grid[j] = Math.min(5, this.grid[j] + 0.6 * cfg.brightness)
        }
      }
    }
    this.pending.length = 0
    const pixels = this.image.data
    const light = cfg.background === 'white'
    for (let i = 0, j = 0; i < this.grid.length; ++i, j += 4) {
      const glow = Math.min(1, this.grid[i] * cfg.brightness)
      if (light) {
        pixels[j] = Math.round(255 - 202 * glow)
        pixels[j + 1] = Math.round(255 - 80 * glow)
        pixels[j + 2] = Math.round(255 - 164 * glow)
      } else {
        pixels[j] = Math.round(7 + 69 * glow)
        pixels[j + 1] = Math.round(13 + 242 * glow)
        pixels[j + 2] = Math.round(15 + 135 * glow)
      }
      pixels[j + 3] = 255
    }
    this.offscreen.getContext('2d')?.putImageData(this.image, 0, 0)
    // Uniform scaling: resize never distorts the real X/Y geometry.
    const factor = this.densityMode ?
      Math.min(width / this.width, height / this.height) : 1
    const rasterW = this.densityMode ? this.width * factor : width
    const rasterH = this.densityMode ? this.height * factor : height
    const ox = (width - rasterW) / 2
    const oy = (height - rasterH) / 2
    ctx.save()
    ctx.imageSmoothingEnabled = false
    ctx.fillStyle = light ? '#ffffff' : '#070d0f'
    ctx.fillRect(0, 0, width, height)
    if (cfg.pointSizePx > 1) {
      // Glow affects presentation only; the crisp source-pixel pass stays exact.
      ctx.globalAlpha = .38
      ctx.filter = `blur(${Math.min(2, (cfg.pointSizePx - 1) * .45)}px)`
      ctx.drawImage(this.offscreen, ox, oy, rasterW, rasterH)
      ctx.globalAlpha = 1
      ctx.filter = 'none'
    }
    ctx.drawImage(this.offscreen, ox, oy, rasterW, rasterH)
    ctx.restore()
  }
}
