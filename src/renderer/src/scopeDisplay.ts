/** Bounded oscilloscope preview history. Gaps in NORMAL trigger windows stay gaps. */
export type Envelope = [number, number]
export interface TimeSlice {
  start: number
  frames: number
  rate: number
  channels: number[]
  data: Envelope[][]
}
export const TIME_DIV_SECONDS = [
  0, 1e-6, 2e-6, 5e-6, 1e-5, 2e-5, 5e-5,
  1e-4, 2e-4, 5e-4, 1e-3, 2e-3, 5e-3,
  1e-2, 2e-2, 5e-2, .1, .2, .5, 1, 2
] as const
export const VOLTS_DIV = [
  0, .001, .002, .005, .01, .02, .05, .1, .2, .5, 1, 2, 5, 10
] as const

export interface ScopeDisplaySettings {
  secondsPerDiv: number // 0 = fit latest available capture window
  horizontalShiftDiv: number // 0 = latest; positive = looking backwards
  voltsPerDiv: number[] // 0 = auto, indexed by physical CH
  centerVolts: number[]
  showGrid: boolean
  held: boolean
  adjustChannel: number
}
export const defaultScopeDisplay = (): ScopeDisplaySettings => ({
  secondsPerDiv: 0,
  horizontalShiftDiv: 0,
  voltsPerDiv: [0, 0, 0, 0],
  centerVolts: [0, 0, 0, 0],
  showGrid: true,
  held: false,
  adjustChannel: 0
})

/** Copy only validated envelope packets; never construct interpolated samples. */
export class ScopeHistory {
  private slices_: TimeSlice[] = []
  readonly maxPackets: number
  constructor(maxPackets = 180) {
    this.maxPackets = maxPackets
    if (!Number.isInteger(maxPackets) || maxPackets < 1 || maxPackets > 2000)
      throw new RangeError('Invalid scope history capacity')
  }
  clear() { this.slices_.length = 0 }
  get slices(): readonly TimeSlice[] { return this.slices_ }
  get latest(): TimeSlice | undefined { return this.slices_[this.slices_.length - 1] }
  ingest(event: {
    start_index?: number, frames?: number, rate?: number, data?: Envelope[][]
  }, channels: number[]): boolean {
    const start = event.start_index, frames = event.frames, rate = event.rate
    if (!Number.isSafeInteger(start) || start! < 0 ||
        !Number.isSafeInteger(frames) || frames! <= 0 ||
        !Number.isFinite(rate) || rate! <= 0 || channels.length < 1 ||
        !Array.isArray(event.data) || event.data.length !== channels.length) return false
    const data: Envelope[][] = []
    for (const row of event.data) {
      if (!Array.isArray(row) || !row.length || row.length > 4096) return false
      const line: Envelope[] = []
      for (const bin of row) {
        if (!Array.isArray(bin) || bin.length !== 2 ||
            !Number.isFinite(bin[0]) || !Number.isFinite(bin[1]) || bin[0] > bin[1])
          return false
        line.push([bin[0], bin[1]])
      }
      data.push(line)
    }
    const old = this.latest
    if (old && (old.rate !== rate ||
        old.channels.join(',') !== channels.join(',') ||
        start! < old.start + old.frames)) this.clear()
    this.slices_.push({
      start: start!, frames: frames!, rate: rate!, channels: [...channels], data
    })
    if (this.slices_.length > this.maxPackets) this.slices_.shift()
    return true
  }
  get hasGaps() {
    return this.slices_.some((s, i) => i > 0 &&
      s.start > this.slices_[i - 1].start + this.slices_[i - 1].frames)
  }
}

export interface ScopeWindow {
  left: number, right: number, rate: number, secondsPerDiv: number
}
export function scopeWindow(latest: TimeSlice | undefined, secondsPerDiv: number,
                            horizontalShiftDiv: number): ScopeWindow | null {
  if (!latest) return null
  const div = secondsPerDiv > 0 ? secondsPerDiv : latest.frames / latest.rate / 10
  const shift = Math.max(0, horizontalShiftDiv)
  const right = latest.start + latest.frames - shift * div * latest.rate
  return { left: right - 10 * div * latest.rate, right, rate: latest.rate, secondsPerDiv: div }
}
export function autoVoltsPerDiv(peakVolts: number): number {
  return Math.max(.000125, Math.abs(peakVolts) / 3.5)
}
export function scopeY(volts: number, centerVolts: number, voltsPerDiv: number,
                       laneCenter: number, pixelsPerDiv: number): number {
  return laneCenter - (volts - centerVolts) / voltsPerDiv * pixelsPerDiv
}

/** Envelopes are grouped by physical pixel column, never joined across missing blocks. */
export function projectEnvelope(slices: readonly TimeSlice[], channel: number,
                                view: ScopeWindow, columns: number) {
  const count = Math.max(1, Math.min(4096, Math.floor(columns)))
  const lo = new Float64Array(count).fill(Infinity)
  const hi = new Float64Array(count).fill(-Infinity)
  const seen = new Uint8Array(count)
  let peak = 0
  let covered = 0
  const span = view.right - view.left
  if (!(span > 0)) return { lo, hi, seen, peak, covered }
  for (const slice of slices) {
    if (slice.rate !== view.rate || slice.start >= view.right ||
        slice.start + slice.frames <= view.left) continue
    const j = slice.channels.indexOf(channel)
    if (j === -1) continue
    const line = slice.data[j]
    for (let b = 0; b < line.length; ++b) {
      const sample = slice.start + (b + .5) * slice.frames / line.length
      if (sample < view.left || sample >= view.right) continue
      const x = Math.floor((sample - view.left) / span * count)
      if (x < 0 || x >= count) continue
      const [low, high] = line[b]
      lo[x] = Math.min(lo[x], low)
      hi[x] = Math.max(hi[x], high)
      seen[x] = 1
      peak = Math.max(peak, Math.abs(low), Math.abs(high))
      covered++
    }
  }
  return { lo, hi, seen, peak, covered }
}


/**
 * Horizontal portions of the observed waveform, derived only from genuine
 * per-bucket min/max values. A bucket is a plateau when its voltage excursion
 * is within one screen-pixel tolerance (e.g. ADC quantization noise).
 *
 * Every segment is clipped to its own recorded bucket interval. No segment
 * is extended into another bucket or across an unobserved acquisition gap.
 * x0 and x1 are coordinates in the requested pixel-column viewport.
 */
export interface ScopePlateau {
  x0: number
  x1: number
  volts: number
  /** Prevent connecting independently triggered capture windows. */
  sliceStart: number
}
export function projectPlateaus(slices: readonly TimeSlice[], channel: number,
                                view: ScopeWindow, columns: number,
                                flatToleranceVolts: number): ScopePlateau[] {
  const count = Math.max(1, Math.min(4096, Math.floor(columns)))
  const span = view.right - view.left
  if (!(span > 0) || !Number.isFinite(flatToleranceVolts) ||
      flatToleranceVolts < 0) return []
  const segments: ScopePlateau[] = []
  for (const slice of slices) {
    if (slice.rate !== view.rate || slice.start >= view.right ||
        slice.start + slice.frames <= view.left) continue
    const channelIndex = slice.channels.indexOf(channel)
    if (channelIndex === -1) continue
    const bins = slice.data[channelIndex]
    let run: ScopePlateau | null = null
    const flush = () => {
      // Subpixel plateaus are already represented by the min/max envelope.
      if (run && run.x1 - run.x0 >= .65) segments.push(run)
      run = null
    }
    for (let b = 0; b < bins.length; b++) {
      const [low, high] = bins[b]
      if (high - low > flatToleranceVolts) {
        flush()
        continue
      }
      // Match the integer boundaries used in C++'s preview() binning.
      const sampleStart = slice.start + Math.floor(b * slice.frames / bins.length)
      const sampleEnd = slice.start + Math.max(
        Math.floor(b * slice.frames / bins.length) + 1,
        Math.floor((b + 1) * slice.frames / bins.length))
      if (sampleEnd <= view.left || sampleStart >= view.right) continue
      const x0 = Math.max(0, (Math.max(sampleStart, view.left) - view.left) / span * count)
      const x1 = Math.min(count, (Math.min(sampleEnd, view.right) - view.left) / span * count)
      if (x1 <= x0) continue
      const volts = (low + high) / 2
      if (run && Math.abs(run.x1 - x0) <= 1e-6 &&
          Math.abs(run.volts - volts) <= flatToleranceVolts) {
        run.x1 = x1
      } else {
        flush()
        run = { x0, x1, volts, sliceStart: slice.start }
      }
    }
    flush()
  }
  return segments
}


/** Measured transitions between adjacent plateau bins in one captured window. */
export function projectPlateauEdges(segments: readonly ScopePlateau[],
                                   toleranceVolts: number) {
  const edges: Array<{ x: number, from: number, to: number }> = []
  for (let i = 1; i < segments.length; i++) {
    const a = segments[i - 1], b = segments[i]
    if (a.sliceStart !== b.sliceStart || Math.abs(a.x1 - b.x0) > 1e-6 ||
        Math.abs(a.volts - b.volts) <= toleranceVolts) continue
    edges.push({ x: b.x0, from: a.volts, to: b.volts })
  }
  return edges
}

/** Zoom to the neighbouring display time/div preset (never changes ADC rate). */
export function stepScopeTimeDivision(
  current: number, latest: Pick<TimeSlice, 'frames' | 'rate'> | undefined,
  direction: -1 | 1
): number {
  const choices = TIME_DIV_SECONDS.filter(value => value > 0)
  const automatic = latest && latest.rate > 0 ? latest.frames / latest.rate / 10 : .001
  const target = current > 0 ? current : automatic
  if (!Number.isFinite(target) || target <= 0) return .001
  let closest = 0
  for (let i = 1; i < choices.length; ++i)
    if (Math.abs(Math.log(choices[i] / target)) <
        Math.abs(Math.log(choices[closest] / target))) closest = i
  return choices[Math.max(0, Math.min(choices.length - 1, closest + direction))]
}
