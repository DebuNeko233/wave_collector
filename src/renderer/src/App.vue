<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import {
  Monitor, Scissor, DataLine, FolderOpened, VideoPlay, VideoPause,
  Download, ArrowDown, ArrowUp, Setting, Aim
} from '@element-plus/icons-vue'
import type { AcqEvent, RecordingConfig, ExportConfig } from '../../preload/index'
import { supportedSampleRates, preferredSampleRate } from './sampleRates'
import { InjectorCRT, injectorDefaults, type InjectorConfig } from './injectorCRT'
import {
  ScopeHistory, defaultScopeDisplay, TIME_DIV_SECONDS, VOLTS_DIV,
  scopeWindow, projectEnvelope, projectPlateaus, projectPlateauEdges, autoVoltsPerDiv, scopeY,
  stepScopeTimeDivision
} from './scopeDisplay'

type Channel = { id: number; enabled: boolean; name: string; color: string }
type LogLevel = 'info' | 'warn' | 'error'

const channels = reactive<Channel[]>([
  { id: 0, enabled: true, name: 'X1', color: '#48c6e8' },
  { id: 1, enabled: true, name: 'Y1', color: '#f1b85d' },
  { id: 2, enabled: false, name: 'X2', color: '#a58af7' },
  { id: 3, enabled: false, name: 'Y2', color: '#6add9a' }
])
const form = reactive<RecordingConfig>({
  source: 'mock', output: '', mask: 3, rate: 1_000_000,
  segmentSeconds: 60, segmentMb: 128, unit: 'mV', names: channels.map(c => c.name)
})
const splitter = reactive<ExportConfig>({
  input: '', output: '', mask: 3, start: 0, count: 0, pointsPerFile: 100000, unit: 'mV'
})

const page = ref<'capture' | 'splitter' | 'settings'>('capture')
const scopeMode = ref<'overlay' | 'stack' | 'xy' | 'injector'>('overlay')
const injector = reactive<InjectorConfig>({ ...injectorDefaults })
const crt = new InjectorCRT()
const crtCounts = reactive({ visible: 0, hidden: 0, unknown: 0, outOfRange: 0, dropped: 0, saturated: 0 })
let lastDisplayLossLog = 0
const crtFullFrame = ref(false)
const crtGeneration = ref(0)
const crtGeometryKey = computed(() => JSON.stringify([
  injector.xChannel, injector.yChannel, injector.ttlChannel, injector.ttlMode,
  injector.debugCandidate, injector.ttlThresholdV, injector.ttlDelaySamples,
  injector.centerXV, injector.centerYV, injector.pixelsPerVX, injector.pixelsPerVY,
  injector.invertX, injector.invertY
]))
const crtReconfiguring = ref(false)
let crtChangeTimer: ReturnType<typeof setTimeout> | undefined
function panCrt(dx: number, dy: number) {
  const xsign = injector.invertX ? -1 : 1
  const ysign = injector.invertY ? -1 : 1
  injector.centerXV = Number((injector.centerXV - dx / (xsign * injector.pixelsPerVX)).toFixed(4))
  injector.centerYV = Number((injector.centerYV + dy / (ysign * injector.pixelsPerVY)).toFixed(4))
}
function zoomCrt(factor: number) {
  injector.pixelsPerVX = Math.min(2000, Math.max(1, Math.round(injector.pixelsPerVX * factor)))
  injector.pixelsPerVY = Math.min(2000, Math.max(1, Math.round(injector.pixelsPerVY * factor)))
}
function resetCrtPosition() {
  injector.centerXV = 0
  injector.centerYV = 0
}
const ttlReady = computed(() => {
  const ids = [injector.xChannel, injector.yChannel, injector.ttlChannel]
  const mask = previewSourceMask.value ?? selectedMask.value
  return new Set(ids).size === 3 && ids.every(id => mask & (1 << id))
})
const ttlStatusText = computed(() => {
  if (!ttlReady.value) return '请在通道设置中启用 X / Y / TTL 三路输入'
  if (injector.ttlMode === 'sync_pulse') return '同步脉冲模式尚未标定，禁止电平门控'
  if (injector.ttlMode === 'unverified')
    return injector.debugCandidate === 'none' ? 'TTLB 未校验：默认不绘制可见轨迹' :
      'TTLB 未校验 · 当前为诊断候选点云'
  return '按已选择的 TTL 电平门控 · 请以现场 CRT 校验极性'
})
function resetInjectorView() {
  crt.reset()
  crtCounts.visible = crtCounts.hidden = crtCounts.unknown = crtCounts.outOfRange = crtCounts.dropped = crtCounts.saturated = 0
  scheduleDraw()
}
function syncInjectorStats() {
  crtCounts.visible = crt.stats.visiblePreview
  crtCounts.hidden = crt.stats.blankedPreview
  crtCounts.unknown = crt.stats.unknownPreview
  crtCounts.outOfRange = crt.stats.outOfRange
  crtCounts.dropped = crt.stats.clippedSamples
  crtCounts.saturated = crt.stats.saturatedHits
}
const xyX = ref(0)
const xyY = ref(1)
// Non-reactive, fixed-size XY point ring: bounded CPU and memory regardless of recording length.
const XY_MAX_POINTS = 4096
const XY_MAX_BATCH = 512
const xyRing = new Float32Array(XY_MAX_POINTS * 2)
let xyHead = 0
let xyCount = 0
const xyDisplayCount = ref(0)
function clearXY() {
  xyHead = 0
  xyCount = 0
  xyDisplayCount.value = 0
}
const showLog = ref(false)
const bridgeReady = ref(false)
const nativeAvailable = ref(false)
const live = ref(false)
const displayOnly = ref(false)
const stopping = ref(false)
const exporting = ref(false)
const replaying = ref(false)
const lastReplayPath = ref('')
const previewSourceMask = ref<number | null>(null)
const actualRate = ref(0)
const captured = ref(0)
const written = ref(0)
const pending = ref(0)
const displayPending = ref(0)
const freeDiskGb = ref<number | null>(null)
const elapsed = ref(0)
const sessionPath = ref('')
const errorText = ref('')
const history = ref<{ at: string; message: string; level: LogLevel }[]>([])
const exportSelections = ref<number[]>([0, 1])

const selected = computed(() => channels.filter(ch => ch.enabled))
const selectedMask = computed(() => channels.reduce((v, ch) => v | (ch.enabled ? 1 << ch.id : 0), 0))
const rates = computed(() => supportedSampleRates(form.source, selectedMask.value))
const rateOptions = computed(() => rates.value.map(rate => ({ value: rate, label: formatRate(rate) })))
const displayRate = computed(() => formatRate(actualRate.value || form.rate))
const statusText = computed(() => stopping.value ? (displayOnly.value ? '正在停止' : '正在保存') : live.value ? (displayOnly.value ? '仅显示中' : '采集中') : replaying.value ? '回放中' : '就绪')
const statusTone = computed(() => stopping.value ? 'busy' : live.value ? 'active' : 'idle')
const previewFrameCount = ref(0)
const previewStart = ref(0)
const preview = ref<[number, number][][]>([])
const scopeHistory = new ScopeHistory(180)
const scopeDisplay = reactive(defaultScopeDisplay())
const scopePacketCount = ref(0)
const scopeHasGaps = ref(false)
const timeDivOptions = TIME_DIV_SECONDS.map(value => ({
  value, label: value === 0 ? '自动' : formatDuration(value) + '/格'
}))
const voltageDivOptions = VOLTS_DIV.map(value => ({
  value, label: value === 0 ? '自动' : (value < 1 ?
    Number((value * 1000).toFixed(3)) + ' mV/格' : value + ' V/格')
}))
function autoScope() {
  scopeDisplay.secondsPerDiv = 0
  scopeDisplay.horizontalShiftDiv = 0
  for (let id = 0; id < 4; id++) {
    scopeDisplay.voltsPerDiv[id] = 0
    scopeDisplay.centerVolts[id] = 0
  }
  scheduleDraw()
}
function onScopeWheel(event: WheelEvent) {
  if (scopeMode.value !== 'overlay' && scopeMode.value !== 'stack') return
  if (!scopeHistory.latest) return
  const delta = event.deltaY || event.deltaX
  if (!delta) return
  event.preventDefault()
  if (event.shiftKey) {
    scopeDisplay.horizontalShiftDiv = Math.max(0, Math.min(50,
      scopeDisplay.horizontalShiftDiv + (delta > 0 ? 1 : -1)))
  } else {
    scopeDisplay.secondsPerDiv = stepScopeTimeDivision(
      scopeDisplay.secondsPerDiv, scopeHistory.latest, delta > 0 ? 1 : -1)
  }
}
function onScopeKeydown(event: KeyboardEvent) {
  if (page.value !== 'capture' || scopeMode.value === 'injector' ||
      event.ctrlKey || event.metaKey || event.altKey || event.repeat) return
  const target = event.target
  if (target instanceof HTMLElement &&
      (target.isContentEditable || target.closest(
        'input, textarea, select, button, [role="combobox"], [role="slider"]'))) return
  if (event.code === 'Space') {
    event.preventDefault()
    scopeDisplay.held = !scopeDisplay.held
  } else if (event.code === 'KeyA') autoScope()
  else if (event.code === 'KeyG') scopeDisplay.showGrid = !scopeDisplay.showGrid
}
function clearScope() {
  scopeHistory.clear()
  scopePacketCount.value = 0
  scopeHasGaps.value = false
}
let previewChannels: number[] = []
let unsubscribe: (() => void) | undefined
let resizeObserver: ResizeObserver | undefined
let framePending = false
const scopeCanvas = ref<HTMLCanvasElement | null>(null)
const scopeViewport = ref<HTMLDivElement | null>(null)
function acceptAlignedSamples(samples: number[][] | undefined) {
  if (scopeMode.value !== 'xy' || !Array.isArray(samples) || samples.length > XY_MAX_BATCH) return
  const xIndex = previewChannels.indexOf(xyX.value)
  const yIndex = previewChannels.indexOf(xyY.value)
  if (xIndex < 0 || yIndex < 0 || xIndex === yIndex) return
  for (const sample of samples) {
    if (!Array.isArray(sample) || sample.length !== previewChannels.length) continue
    const x = sample[xIndex], y = sample[yIndex]
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    const position = xyHead * 2
    xyRing[position] = x
    xyRing[position + 1] = y
    xyHead = (xyHead + 1) % XY_MAX_POINTS
    xyCount = Math.min(xyCount + 1, XY_MAX_POINTS)
  }
  xyDisplayCount.value = xyCount
}
function drawXY(ctx: CanvasRenderingContext2D, left: number, right: number, top: number, bottom: number) {
  const cx = (left + right) / 2, cy = (top + bottom) / 2
  const width = right - left, height = bottom - top
  ctx.fillStyle = '#91a9bb'
  ctx.font = '11px Consolas, Menlo, monospace'
  ctx.textAlign = 'left'
  ctx.fillText(`Y · ${channels[xyY.value]?.name ?? 'Y'}`, left + 9, top + 15)
  ctx.textAlign = 'right'
  ctx.fillText(`X · ${channels[xyX.value]?.name ?? 'X'}`, right - 8, bottom - 10)
  ctx.textAlign = 'left'
  if (xyX.value === xyY.value || !xyCount) {
    ctx.textAlign = 'center'
    ctx.font = '13px "Microsoft YaHei UI", system-ui, sans-serif'
    ctx.fillText(xyX.value === xyY.value ? '请选择两个不同通道' : '等待同步 XY 数据', cx, cy - 14)
    ctx.textAlign = 'left'
    return
  }
  const first = (xyHead + XY_MAX_POINTS - xyCount) % XY_MAX_POINTS
  let peak = .0005
  for (let i = 0; i < xyCount; ++i) {
    const p = ((first + i) % XY_MAX_POINTS) * 2
    peak = Math.max(peak,
      Math.abs(xyRing[p] - scopeDisplay.centerVolts[xyX.value]),
      Math.abs(xyRing[p + 1] - scopeDisplay.centerVolts[xyY.value]))
  }
  const autoScale = Math.min(width, height) * .44 / peak
  const divX = scopeDisplay.voltsPerDiv[xyX.value]
  const divY = scopeDisplay.voltsPerDiv[xyY.value]
  const scaleX = divX > 0 ? width / (10 * divX) : autoScale
  const scaleY = divY > 0 ? height / (8 * divY) : autoScale
  ctx.strokeStyle = 'rgba(112,159,189,.34)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(left, cy + .5); ctx.lineTo(right, cy + .5)
  ctx.moveTo(cx + .5, top); ctx.lineTo(cx + .5, bottom)
  ctx.stroke()
  ctx.save()
  ctx.beginPath(); ctx.rect(left, top, width, height); ctx.clip()
  ctx.fillStyle = '#6ceac6'; ctx.globalAlpha = .68
  for (let i = 0; i < xyCount; ++i) {
    const p = ((first + i) % XY_MAX_POINTS) * 2
    ctx.fillRect(
      cx + (xyRing[p] - scopeDisplay.centerVolts[xyX.value]) * scaleX - .8,
      cy - (xyRing[p + 1] - scopeDisplay.centerVolts[xyY.value]) * scaleY - .8,
      1.6, 1.6)
  }
  ctx.restore()
}

function formatRate(rate: number): string {
  if (rate >= 1e9) return `${Number((rate / 1e9).toFixed(3))} GSa/s`
  if (rate >= 1e6) return `${Number((rate / 1e6).toFixed(3))} MSa/s`
  if (rate >= 1e3) return `${Number((rate / 1e3).toFixed(3))} kSa/s`
  return `${Number(rate.toFixed(2))} Sa/s`
}
function formatVoltage(volts: number): string {
  return volts < 1 ? String(Number((volts * 1000).toPrecision(3))) + ' mV' :
    String(Number(volts.toPrecision(3))) + ' V'
}
function formatCount(n: number): string { return Math.max(0, n).toLocaleString('zh-CN') }
function formatSeconds(n: number): string {
  const s = Math.max(0, Math.floor(n))
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}
function formatDuration(s: number): string {
  if (s >= 1) return `${Number(s.toFixed(2))} s`
  if (s >= 0.001) return `${Number((s * 1000).toFixed(2))} ms`
  return `${Number((s * 1e6).toFixed(2))} μs`
}
function log(message: string, level: LogLevel = 'info') {
  history.value.unshift({ at: new Date().toLocaleTimeString('zh-CN', { hour12: false }), message, level })
  history.value = history.value.slice(0, 100)
  if (level === 'error') errorText.value = message
}
function scheduleDraw() {
  if (framePending) return
  framePending = true
  requestAnimationFrame(drawScope)
}
function drawScope() {
  framePending = false
  const canvas = scopeCanvas.value
  if (!canvas) return
  const bounds = canvas.getBoundingClientRect()
  const width = Math.max(160, bounds.width)
  const height = Math.max(160, bounds.height)
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1))
  // Do not recreate the potentially multi-megabyte backing buffer on every preview.
  const pixelWidth = Math.round(width * dpr)
  const pixelHeight = Math.round(height * dpr)
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth
    canvas.height = pixelHeight
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  if (scopeMode.value === 'injector') {
    crt.paint(ctx, width, height, injector)
    syncInjectorStats()
    ctx.textAlign = 'left'
    ctx.font = '12px "Microsoft YaHei UI", system-ui, sans-serif'
    ctx.fillStyle = injector.background === 'dark' ? '#ffbe87' : '#985013'
    if (injector.ttlMode === 'unverified' || injector.ttlMode === 'sync_pulse' || !ttlReady.value)
      ctx.fillText(ttlStatusText.value, 16, 23)
    return
  }
  ctx.fillStyle = '#0a101a'
  ctx.fillRect(0, 0, width, height)
  const left = 22, right = width - 23, top = 22, bottom = height - 29
  const gridWidth = right - left, gridHeight = bottom - top
  ctx.lineWidth = 1
  if (scopeDisplay.showGrid) {
  for (let x = 0; x <= 10; x++) {
    const px = left + x * gridWidth / 10
    ctx.strokeStyle = x === 5 ? 'rgba(108,139,170,.23)' : 'rgba(91,123,149,.115)'
    ctx.beginPath(); ctx.moveTo(px + .5, top); ctx.lineTo(px + .5, bottom); ctx.stroke()
  }
  for (let y = 0; y <= 8; y++) {
    const py = top + y * gridHeight / 8
    ctx.strokeStyle = y === 4 ? 'rgba(108,139,170,.23)' : 'rgba(91,123,149,.115)'
    ctx.beginPath(); ctx.moveTo(left, py + .5); ctx.lineTo(right, py + .5); ctx.stroke()
  }
  }
  ctx.fillStyle = '#60748b'
  ctx.font = '11px Consolas, Menlo, monospace'
  if (scopeMode.value === 'xy') {
    drawXY(ctx, left, right, top, bottom)
    return
  }
  const newest = scopeHistory.latest
  const windowRange = scopeWindow(newest, scopeDisplay.secondsPerDiv,
    scopeDisplay.horizontalShiftDiv)
  if (!windowRange) {
    ctx.fillStyle = '#5d7289'
    ctx.textAlign = 'center'
    ctx.font = '13px "Microsoft YaHei UI", system-ui, sans-serif'
    ctx.fillText('等待采样数据', width / 2, height / 2)
    ctx.textAlign = 'left'
    return
  }
  ctx.fillStyle = '#60748b'
  const shift = Math.max(0, scopeDisplay.horizontalShiftDiv)
  ctx.fillText('-' + formatDuration((shift + 10) * windowRange.secondsPerDiv),
    left, height - 10)
  ctx.textAlign = 'right'
  ctx.fillText(shift > 0 ? '-' + formatDuration(shift * windowRange.secondsPerDiv)
    : '0', right, height - 10)
  ctx.textAlign = 'left'
  // Pixel-column envelopes preserve observed extrema and omit unobserved time
  // ranges. Never join independently triggered SDK windows.
  const plotColumns = Math.max(1, Math.floor(gridWidth))
  const plots = previewChannels.map(id => ({
    id, p: projectEnvelope(scopeHistory.slices, id, windowRange, plotColumns)
  })).filter(item => item.p.covered > 0)
  if (!plots.length) {
    ctx.fillStyle = '#5d7289'
    ctx.textAlign = 'center'
    ctx.fillText('当前时间范围没有预览数据', width / 2, height / 2)
    ctx.textAlign = 'left'
    return
  }
  let globalPeak = .0005
  if (scopeMode.value === 'overlay') {
    for (const { id, p } of plots)
      globalPeak = Math.max(globalPeak, p.peak + Math.abs(scopeDisplay.centerVolts[id]))
  }
  plots.forEach(({ id, p }, lane) => {
    const laneCount = scopeMode.value === 'stack' ? plots.length : 1
    const laneHeight = gridHeight / laneCount
    const laneTop = top + (scopeMode.value === 'stack' ? lane * laneHeight : 0)
    const center = laneTop + laneHeight / 2
    const manual = scopeDisplay.voltsPerDiv[id]
    const peak = scopeMode.value === 'stack'
      ? Math.max(.0005, p.peak + Math.abs(scopeDisplay.centerVolts[id])) : globalPeak
    const voltsDiv = manual > 0 ? manual : autoVoltsPerDiv(peak)
    const pixelsDiv = laneHeight / 8
    const color = channels[id].color
    ctx.save()
    ctx.beginPath()
    ctx.rect(left, laneTop, gridWidth, laneHeight)
    ctx.clip()
    ctx.strokeStyle = color
    ctx.globalAlpha = .92
    ctx.lineWidth = 1.2
    // Draw both measured edge envelopes and real flat-level spans. The old
    // min/max-only renderer made square-wave plateaus effectively invisible.
    const flatTolerance = voltsDiv / pixelsDiv * 1.5
    ctx.beginPath()
    for (let x = 0; x < p.seen.length; ++x) {
      if (!p.seen[x] || p.hi[x] - p.lo[x] <= flatTolerance) continue
      const pixelX = left + (x + .5) * gridWidth / plotColumns
      ctx.moveTo(pixelX, scopeY(p.lo[x], scopeDisplay.centerVolts[id], voltsDiv,
        center, pixelsDiv))
      ctx.lineTo(pixelX, scopeY(p.hi[x], scopeDisplay.centerVolts[id], voltsDiv,
        center, pixelsDiv))
    }
    ctx.stroke()
    ctx.beginPath()
    // Each horizontal segment belongs to a *measured* low-variation bin/run,
    // clipped to its own acquisition interval. Missing data stays blank.
    const plateaus = projectPlateaus(scopeHistory.slices, id, windowRange,
      plotColumns, flatTolerance)
    for (const segment of plateaus) {
      const y = scopeY(segment.volts, scopeDisplay.centerVolts[id],
        voltsDiv, center, pixelsDiv)
      ctx.moveTo(left + segment.x0 * gridWidth / plotColumns, y)
      ctx.lineTo(left + segment.x1 * gridWidth / plotColumns, y)
    }
    // A level changes exactly at a bucket boundary only when there are
    // adjoining real samples. Never bridge different hardware trigger windows.
    for (const edge of projectPlateauEdges(plateaus, flatTolerance)) {
      const x = left + edge.x * gridWidth / plotColumns
      ctx.moveTo(x, scopeY(edge.from, scopeDisplay.centerVolts[id],
        voltsDiv, center, pixelsDiv))
      ctx.lineTo(x, scopeY(edge.to, scopeDisplay.centerVolts[id],
        voltsDiv, center, pixelsDiv))
    }
    ctx.stroke()
    ctx.restore()
    if (scopeMode.value === 'stack') {
      ctx.fillStyle = color
      ctx.font = '11px Consolas, Menlo, monospace'
      ctx.fillText(channels[id].name, left + 10, laneTop + 17)
      ctx.fillStyle = '#8297ad'
      ctx.textAlign = 'right'
      ctx.fillText(formatVoltage(voltsDiv) + '/格', right - 8, laneTop + 17)
      ctx.textAlign = 'left'
      if (lane > 0) {
        ctx.strokeStyle = '#25364a'
        ctx.beginPath()
        ctx.moveTo(left, laneTop)
        ctx.lineTo(right, laneTop)
        ctx.stroke()
      }
    }
  })
}
function handleEvent(event: AcqEvent & { start_index?: number }) {
  switch (event.type) {
    case 'connecting': log('连接采集设备'); break
    case 'replay_started':
      replaying.value = true
      crtFullFrame.value = Boolean(event.crt_density_active)
      crtGeneration.value = 0
      lastDisplayLossLog = 0
      crtReconfiguring.value = false
      previewSourceMask.value = event.channel_mask ?? null
      previewChannels = channels.filter(ch => (previewSourceMask.value ?? 0) & (1 << ch.id)).map(ch => ch.id)
      actualRate.value = event.rate || 0
      captured.value = event.total_frames || 0
      preview.value = []
      previewFrameCount.value = 0
      clearScope()
      clearXY()
      resetInjectorView()
      if (!event.ttl_present) log('回放文件缺少所选 TTL 通道：不绘制可信轨迹', 'warn')
      log('正在回放已保存的 ' + (event.source || '') + ' 波形')
      break
    case 'replay_done':
      replaying.value = false
      log(`回放结束 · 渲染采样窗口 ${event.packets ?? 0} 组，显示抽样 ${formatCount(event.displayed_frames || 0)} 帧`)
      break
    case 'started':
      live.value = true; stopping.value = false; errorText.value = ''
      displayOnly.value = event.display_only === true
      crtFullFrame.value = Boolean(event.crt_density_active)
      crtGeneration.value = 0
      lastDisplayLossLog = 0
      crtReconfiguring.value = false
      sessionPath.value = event.folder || ''
      clearScope()
      clearXY()
      actualRate.value = event.rate || 0
      log(displayOnly.value ? '仅显示已启动 · 不保存文件' : `采集开始 · ${sessionPath.value}`)
      break
    case 'stats':
      captured.value = event.captured || 0
      written.value = event.written || 0
      pending.value = event.pending_blocks || 0
      displayPending.value = event.display_pending_blocks || 0
      if (typeof event.disk_free_bytes === 'number' && event.disk_free_bytes < 1e15)
        freeDiskGb.value = event.disk_free_bytes / 1e9
      elapsed.value = event.elapsed_s || 0
      break
    case 'crt_reconfigured':
      crtGeneration.value = event.generation ?? (crtGeneration.value + 1)
      crtReconfiguring.value = false
      crt.reset()
      syncInjectorStats()
      scheduleDraw()
      break
    case 'crt_density':
      if (crtReconfiguring.value || (event.generation ?? 0) !== crtGeneration.value) break
      if (event.data_base64 && crt.ingestDensity({
        ...event, data: event.data_base64
      }, injector)) {
        syncInjectorStats()
        scheduleDraw()
        if (crtCounts.dropped - lastDisplayLossLog >= 8192) {
          lastDisplayLossLog = crtCounts.dropped
          log(`显示侧遗漏 ${formatCount(crtCounts.dropped)} 帧，原始录制不受影响`, 'warn')
        }
      }
      break
    case 'preview':
      if (!scopeDisplay.held) {
        preview.value = event.data || []
        previewStart.value = event.start_index || 0
        previewFrameCount.value = event.frames || 0
        if (scopeHistory.ingest({
          start_index: event.start_index, frames: event.frames,
          rate: event.rate, data: event.data
        }, previewChannels)) {
          scopePacketCount.value = scopeHistory.slices.length
          scopeHasGaps.value = scopeHistory.hasGaps
        }
        acceptAlignedSamples(event.aligned_samples)
      }
      if (scopeMode.value === 'injector' && !crtFullFrame.value) {
        crt.ingest(event.aligned_samples, event.ttl_aligned, previewChannels, injector)
        syncInjectorStats()
      }
      scheduleDraw()
      break
    case 'stopped':
      captured.value = event.captured || 0; written.value = event.written || 0
      live.value = false; stopping.value = false
      log(displayOnly.value ? '仅显示已停止' : `写入完成 · ${formatCount(written.value)} 帧`)
      displayOnly.value = false
      break
    case 'process_exit':
      live.value = false; stopping.value = false; displayOnly.value = false
      if (event.code !== 0) log(`采集进程异常结束，代码 ${event.code}`, 'error')
      break
    case 'error':
      log(event.message || '采集错误', 'error')
      ElMessage.error(event.message || '采集错误')
      break
    case 'export_done': log(`导出 ${event.files ?? 0} 份 CSV · ${formatCount(event.frames || 0)} 帧`); break
    case 'log': log(event.message || '系统消息', 'warn'); break
  }
}
watch([rates, selectedMask], () => {
  if (!live.value && rates.value.length && !rates.value.includes(form.rate)) form.rate = preferredSampleRate(rates.value)
}, { immediate: true })
watch([scopeMode, () => form.unit, selectedMask], scheduleDraw)
watch(scopeDisplay, () => {
  scheduleDraw()
  try {
    const persist = { ...scopeDisplay, held: false }
    localStorage.setItem('wave-collector-scope-settings', JSON.stringify(persist))
  } catch { /* Ignore unavailable browser storage */ }
}, { deep: true })
// Geometry/TTL changes invalidate old pixel locations. Presentation-only
// brightness, persistence, size and background never clear existing points.
watch(crtGeometryKey, () => {
  resetInjectorView()
  if (live.value && crtFullFrame.value) {
    crtReconfiguring.value = true
    if (crtChangeTimer) clearTimeout(crtChangeTimer)
    crtChangeTimer = setTimeout(() => {
      const settings = { ...injector, rasterWidth: 800, rasterHeight: 500 }
      void window.acquisition.updateCrt(settings).catch(error => {
        crtReconfiguring.value = false
        log('显示标定更新失败：' + String(error), 'error')
      })
    }, 180)
  }
})
watch(injector, () => {
  try { localStorage.setItem('wave-collector-injector-settings', JSON.stringify(injector)) }
  catch { /* Settings storage may be unavailable */ }
  scheduleDraw()
}, { deep: true })
watch([xyX, xyY], () => { clearXY(); scheduleDraw() })
watch(selectedMask, () => {
  const ids = selected.value.map(ch => ch.id)
  if (!ids.includes(xyX.value)) xyX.value = ids[0] ?? 0
  if (!ids.includes(xyY.value) || xyY.value === xyX.value)
    xyY.value = ids.find(id => id !== xyX.value) ?? xyX.value
  clearXY()
  clearScope()
  if (!ids.includes(scopeDisplay.adjustChannel))
    scopeDisplay.adjustChannel = ids[0] ?? 0
  scheduleDraw()
})
watch(page, async () => {
  await nextTick()
  resizeObserver?.disconnect()
  if (scopeViewport.value) resizeObserver?.observe(scopeViewport.value)
  scheduleDraw()
})

let crtTimer: ReturnType<typeof setInterval> | undefined
onMounted(async () => {
  try {
    const raw = localStorage.getItem('wave-collector-scope-settings')
    if (raw) {
      const saved = JSON.parse(raw) as Partial<typeof scopeDisplay>
      if (TIME_DIV_SECONDS.includes(saved.secondsPerDiv as typeof TIME_DIV_SECONDS[number]))
        scopeDisplay.secondsPerDiv = saved.secondsPerDiv!
      if (Number.isInteger(saved.horizontalShiftDiv) && saved.horizontalShiftDiv! >= 0 &&
          saved.horizontalShiftDiv! <= 50)
        scopeDisplay.horizontalShiftDiv = saved.horizontalShiftDiv!
      if (Array.isArray(saved.voltsPerDiv) && saved.voltsPerDiv.length === 4 &&
          saved.voltsPerDiv.every(x => VOLTS_DIV.includes(x as typeof VOLTS_DIV[number])))
        scopeDisplay.voltsPerDiv = [...saved.voltsPerDiv]
      if (Array.isArray(saved.centerVolts) && saved.centerVolts.length === 4 &&
          saved.centerVolts.every(x => Number.isFinite(x) && Math.abs(x) <= 100))
        scopeDisplay.centerVolts = [...saved.centerVolts]
      if (typeof saved.showGrid === 'boolean') scopeDisplay.showGrid = saved.showGrid
      if (Number.isInteger(saved.adjustChannel) && saved.adjustChannel! >= 0 &&
          saved.adjustChannel! <= 3) scopeDisplay.adjustChannel = saved.adjustChannel!
    }
  } catch { /* Invalid saved scope settings */ }
  try {
    const raw = localStorage.getItem('wave-collector-injector-settings')
    if (raw) {
      const settings = JSON.parse(raw) as Partial<InjectorConfig>
      for (const name of Object.keys(injectorDefaults) as (keyof InjectorConfig)[]) {
        const v = settings[name]
        if (typeof v === typeof injectorDefaults[name] && (typeof v !== 'number' || Number.isFinite(v)))
          Object.assign(injector, { [name]: v })
      }
    }
  } catch { /* ignore invalid saved CRT settings */ }
  crtTimer = setInterval(() => {
    if (page.value === 'capture' && scopeMode.value === 'injector') scheduleDraw()
  }, 80) // bounded 12.5 fps phosphor decay
  const saved = localStorage.getItem('wave-collector-ui')
  if (saved) {
    try {
      const values = JSON.parse(saved)
      if (Array.isArray(values.names) && values.names.length === 4) channels.forEach((c, i) => c.name = String(values.names[i]).slice(0, 60))
      if (typeof values.output === 'string') form.output = values.output
    } catch { /* ignore invalid saved settings */ }
  }
  window.addEventListener('resize', scheduleDraw)
  window.addEventListener('keydown', onScopeKeydown)
  if (scopeViewport.value) {
    resizeObserver = new ResizeObserver(scheduleDraw)
    resizeObserver.observe(scopeViewport.value)
  }
  scheduleDraw()
  const api = window.acquisition
  if (!api || typeof api.status !== 'function' || typeof api.onEvent !== 'function') {
    log('Electron 预加载桥接不可用；请启动桌面程序而非直接打开网页', 'error')
    return
  }
  bridgeReady.value = true
  unsubscribe = api.onEvent(handleEvent)
  try {
    const status = await api.status()
    nativeAvailable.value = status.available
    if (!form.output) form.output = status.defaultOutput
    splitter.output = form.output
  } catch (e) { log(String(e), 'error') }
})
onBeforeUnmount(() => {
  unsubscribe?.()
  resizeObserver?.disconnect()
  window.removeEventListener('resize', scheduleDraw)
  window.removeEventListener('keydown', onScopeKeydown)
  if (crtTimer) clearInterval(crtTimer)
  if (crtChangeTimer) clearTimeout(crtChangeTimer)
})

async function pickFolder(target: 'record' | 'export') {
  if (!bridgeReady.value) return ElMessage.error('桌面桥接不可用')
  const path = await window.acquisition.chooseDirectory()
  if (path) {
    if (target === 'record') form.output = path
    else splitter.output = path
  }
}
async function pickInput() {
  if (!bridgeReady.value) return ElMessage.error('桌面桥接不可用')
  const path = await window.acquisition.chooseInput()
  if (path) splitter.input = path
}
async function beginRecord(save = true) {
  if (!bridgeReady.value || !nativeAvailable.value) return ElMessage.error('原生采集程序不可用')
  if (replaying.value) return ElMessage.warning('请先完成离线回放')
  if (!selectedMask.value) return ElMessage.warning('请开启至少一个通道')
  if (save && !form.output) return ElMessage.warning('请选择记录目录')
  if (!rates.value.includes(form.rate)) return ElMessage.warning('请选择有效采样率')
  if (channels.some(c => !c.name.trim() || c.name.includes('|'))) return ElMessage.warning('通道名不能为空且不能包含 |')
  if (scopeMode.value === 'injector' && !ttlReady.value)
    return ElMessage.warning('注入机显示需要启用三个不同的 X/Y/TTL 通道')
  previewSourceMask.value = null
  displayOnly.value = !save
  sessionPath.value = ''
  freeDiskGb.value = null
  form.mask = selectedMask.value
  form.names = channels.map(c => c.name.trim())
  previewChannels = selected.value.map(c => c.id)
  preview.value = []; previewFrameCount.value = 0
  clearXY()
  clearScope()
  scopeDisplay.held = false
  resetInjectorView()
  captured.value = 0; written.value = 0; pending.value = 0; elapsed.value = 0
  actualRate.value = 0; errorText.value = ''
  await nextTick()
  scheduleDraw()
  try {
    localStorage.setItem('wave-collector-ui', JSON.stringify({ names: form.names, output: form.output }))
    const cfg = { ...form, names: [...form.names], injector: { ...injector, rasterWidth: 800, rasterHeight: 500 } }
    if (save) await window.acquisition.record(cfg)
    else await window.acquisition.display(cfg)
    live.value = true
  } catch (e) { displayOnly.value = false; log(String(e), 'error'); ElMessage.error(String(e)) }
}
async function replayExisting() {
  if (!bridgeReady.value || !nativeAvailable.value || live.value || replaying.value)
    return ElMessage.warning('当前无法导入波形')
  const input = await window.acquisition.chooseReplay()
  if (!input) return
  lastReplayPath.value = input
  await rebuildReplay(input)
}
async function rebuildReplay(input = lastReplayPath.value) {
  if (!input || live.value || replaying.value) return
  scopeMode.value = 'injector'
  page.value = 'capture'
  replaying.value = true
  crtFullFrame.value = false
  crtGeneration.value = 0
  crtReconfiguring.value = false
  try {
    await window.acquisition.replay({
      input, ttlChannel: injector.ttlChannel, ttlDelaySamples: injector.ttlDelaySamples,
      injector: { ...injector, rasterWidth: 800, rasterHeight: 500 }
    })
  } catch (e) { log(String(e), 'error'); ElMessage.error(String(e)) }
  finally { replaying.value = false }
}
async function stopRecord() {
  if (!bridgeReady.value || !live.value || stopping.value) return
  stopping.value = true
  try { await window.acquisition.stop(); log(displayOnly.value ? '正在停止显示' : '等待剩余数据写盘') }
  catch (e) { stopping.value = false; log(String(e), 'error'); ElMessage.error(String(e)) }
}
async function exportCsv() {
  if (!bridgeReady.value) return ElMessage.error('桌面桥接不可用')
  if (!splitter.input || !splitter.output) return ElMessage.warning('请设置输入记录和导出目录')
  const mask = exportSelections.value.reduce((m, id) => m | (1 << id), 0)
  if (!mask) return ElMessage.warning('请选择导出通道')
  exporting.value = true
  try {
    const result = await window.acquisition.exportCsv({ ...splitter, mask })
    ElMessage.success(`导出完成 · ${result.files || 0} 份 CSV`)
  } catch (e) { log(String(e), 'error'); ElMessage.error(String(e)) }
  finally { exporting.value = false }
}
</script>

<template>
  <div class="application">
    <aside class="rail">
      <div class="brand-symbol" aria-label="Wave Collector"><el-icon :size="24" class="brand-icon"><DataLine /></el-icon></div>
      <div class="rail-navigation">
        <button class="rail-link" :class="{ selected: page === 'capture' }" title="采集" aria-label="采集" @click="page = 'capture'">
          <el-icon :size="20" class="rail-icon"><Monitor /></el-icon>
        </button>
        <button class="rail-link" :class="{ selected: page === 'splitter' }" title="分割器" aria-label="分割器" @click="page = 'splitter'">
          <el-icon :size="20" class="rail-icon"><Scissor /></el-icon>
        </button>
        <button class="rail-link" :class="{ selected: page === 'settings' }" title="注入机设置" aria-label="注入机设置" @click="page = 'settings'">
          <el-icon :size="20" class="rail-icon"><Setting /></el-icon>
        </button>
      </div>
      <div class="rail-bottom">WC</div>
    </aside>

    <div class="app-content">
      <header class="app-topbar">
        <div class="app-heading">
          <h1>{{ page === 'capture' ? '波形采集' : page === 'splitter' ? '记录分割' : '注入机显示设置' }}</h1>
          <span class="header-divider"></span>
          <span class="hardware-name">{{ form.source === 'hantek' ? 'HT6004BX' : '模拟设备' }}</span>
        </div>
        <div class="topbar-actions">
          <span v-if="page === 'capture'" class="header-rate">{{ displayRate }}</span>
          <span class="capture-state" :class="statusTone"><i></i>{{ page === 'capture' ? statusText : '离线处理' }}</span>
        </div>
      </header>

      <div v-if="page === 'capture'" class="capture-layout">
        <div class="capture-main">
          <div v-if="errorText" class="inline-alert">{{ errorText }} <button aria-label="关闭错误" @click="errorText = ''">×</button></div>
          <div v-if="!bridgeReady || !nativeAvailable" class="inline-alert subtle">
            {{ !bridgeReady ? 'Electron 桥接未加载；请使用桌面程序启动' : '未找到 zw_acq，请先运行 pnpm build:native' }}
          </div>
          <section class="scope-surface">
            <div class="scope-toolbar">
              <div class="scope-label"><span class="live-indicator" :class="{ running: live }"></span>示波视图</div>
              <div class="scope-toolbar-end">
                <div v-if="scopeMode === 'xy'" class="xy-pickers">
                  <label class="xy-picker">X
                    <el-select v-model="xyX" size="small" aria-label="李萨如 X 轴通道">
                      <el-option v-for="ch in selected" :key="ch.id" :label="`CH${ch.id+1} · ${ch.name}`" :value="ch.id" />
                    </el-select>
                  </label>
                  <label class="xy-picker">Y
                    <el-select v-model="xyY" size="small" aria-label="李萨如 Y 轴通道">
                      <el-option v-for="ch in selected" :key="ch.id" :label="`CH${ch.id+1} · ${ch.name}`" :value="ch.id" />
                    </el-select>
                  </label>
                </div>
                <div v-else-if="scopeMode === 'injector'" class="implant-mode-note">
                  <span class="implant-channel-map">X CH{{ injector.xChannel + 1 }} · Y CH{{ injector.yChannel + 1 }} · TTL CH{{ injector.ttlChannel + 1 }}</span>
                  <el-button link size="small" @click="page = 'settings'">设置</el-button>
                  <el-button link size="small" :disabled="!bridgeReady || live || replaying" @click="replayExisting">导入回放</el-button>
                  <el-button v-if="lastReplayPath" link size="small" :disabled="live || replaying" @click="rebuildReplay()">按新设置重绘</el-button>
                </div>
                <div v-else class="trace-legend" role="group" aria-label="调节通道">
                  <button v-for="ch in selected" :key="ch.id" type="button" class="trace-key"
                    :class="{ focused: scopeDisplay.adjustChannel === ch.id }"
                    :aria-pressed="scopeDisplay.adjustChannel === ch.id"
                    :title="'选择 CH' + (ch.id + 1) + ' 调节垂直档位'"
                    @click="scopeDisplay.adjustChannel = ch.id">
                    <i :style="{ background: ch.color }"></i>{{ ch.name }}
                  </button>
                </div>
                <div v-if="scopeMode !== 'injector'" class="scope-toolbar-tools" role="group" aria-label="显示快捷操作">
                  <el-button :icon="Aim" size="small" title="自动适配（A）"
                    aria-label="自动适配" @click="autoScope" />
                  <el-button :icon="scopeDisplay.held ? VideoPlay : VideoPause" size="small"
                    :title="scopeDisplay.held ? '继续画面（空格）' : '暂停画面（空格）'"
                    :aria-label="scopeDisplay.held ? '继续画面' : '暂停画面'"
                    @click="scopeDisplay.held = !scopeDisplay.held" />
                </div>
                <el-segmented v-model="scopeMode" class="scope-mode" :options="[{ label: '叠加', value: 'overlay' }, { label: '分轨', value: 'stack' }, { label: 'XY', value: 'xy', disabled: selected.length < 2 }, { label: '注入机', value: 'injector' }]" size="small" />
              </div>
            </div>
            <div ref="scopeViewport" class="scope-viewport">
              <canvas ref="scopeCanvas" class="scope-canvas"
                :title="scopeMode === 'overlay' || scopeMode === 'stack' ? '滚轮缩放时基 · Shift+滚轮平移' : undefined"
                @wheel="onScopeWheel"></canvas>
              <div v-if="scopeMode === 'injector'" class="crt-control-pad">
                <button title="向左平移" @click="panCrt(-48,0)">←</button>
                <button title="向上平移" @click="panCrt(0,-48)">↑</button>
                <button title="向下平移" @click="panCrt(0,48)">↓</button>
                <button title="向右平移" @click="panCrt(48,0)">→</button>
                <button title="放大" @click="zoomCrt(1.25)">＋</button>
                <button title="缩小" @click="zoomCrt(0.8)">－</button>
                <button title="中心回零" @click="resetCrtPosition">⌖</button>
              </div>
              <span v-if="scopeMode === 'injector' && crtReconfiguring" class="crt-updating">正在更新显示</span>
            </div>
            <div class="scope-foot">
              <span>{{ scopeMode === 'injector' ? `有效预览 ${formatCount(crtCounts.visible)} · 消隐 ${formatCount(crtCounts.hidden)}` : scopeMode === 'xy' ? `${formatCount(xyDisplayCount)} / ${XY_MAX_POINTS} 点（显示上限）` : previewFrameCount ? `${formatCount(previewFrameCount)} 点 / 窗口` : '未开始采集' }}</span>
              <span v-if="(scopeMode === 'overlay' || scopeMode === 'stack') && previewFrameCount > 0"
                class="scope-frame-index" :title="'起始帧 #' + formatCount(previewStart)">#{{ formatCount(previewStart) }}</span>
              <span>{{ scopeMode === 'injector' ? `未判定 ${formatCount(crtCounts.unknown)} · 超范围 ${formatCount(crtCounts.outOfRange)} · 显示遗漏 ${formatCount(crtCounts.dropped)}${crtCounts.saturated ? ' · 密度饱和 ' + formatCount(crtCounts.saturated) : ''}` : scopeMode === 'xy' ? (scopeDisplay.held ? '画面暂停' : '同步点绘') : (scopeDisplay.held ? '画面暂停' : (scopeHasGaps ? '预览窗口有间隔' : '分箱包络') + ' · ' + scopePacketCount + ' 组') }}</span>
            </div>
          </section>

          <div class="record-metrics">
            <div class="metric"><small>已采集</small><strong>{{ formatCount(captured) }}</strong><span>frames</span></div>
            <div class="metric"><small>{{ displayOnly ? '显示模式' : '已写入' }}</small><strong>{{ displayOnly ? 'LIVE' : formatCount(written) }}</strong><span>{{ displayOnly ? '无存盘' : 'frames' }}</span></div>
            <div class="metric"><small>缓冲队列</small><strong>{{ pending }}</strong><span>/ 128<span v-if="crtFullFrame"> · 显示 {{ displayPending }}/32</span></span></div>
            <div class="metric"><small>记录时长</small><strong>{{ formatSeconds(elapsed) }}</strong></div>
          </div>

          <section class="event-area" :class="{ expanded: showLog }">
            <button class="events-toggle" @click="showLog = !showLog">
              <span>事件记录 <em>{{ history.length }}</em></span>
              <el-icon :size="14" class="events-chevron"><component :is="showLog ? ArrowUp : ArrowDown" /></el-icon>
            </button>
            <div v-if="showLog" class="event-list">
              <div v-if="!history.length" class="events-empty">暂无记录</div>
              <div v-for="(item, index) in history.slice(0, 12)" :key="index" class="event-item" :class="item.level">
                <time>{{ item.at }}</time><span>{{ item.message }}</span>
              </div>
            </div>
          </section>
        </div>

        <aside class="control-aside">
          <div class="control-scroll">
            <section class="settings-group">
              <h2>采集</h2>
              <div class="field"><label>设备</label>
                <el-select v-model="form.source" :disabled="live">
                  <el-option label="模拟设备" value="mock" />
                  <el-option label="HT6004BX" value="hantek" />
                </el-select>
              </div>
              <div class="field"><label>采样率</label>
                <el-select v-model="form.rate" :disabled="live || !rates.length" filterable>
                  <el-option v-for="item in rateOptions" :key="item.value" :label="item.label" :value="item.value" />
                </el-select>
              </div>
              <div class="field"><label>电压单位</label>
                <el-segmented v-model="form.unit" :options="['V', 'mV']" :disabled="live" block />
              </div>
            </section>

            <section class="settings-group">
              <div class="group-heading"><h2>通道</h2><small>{{ selected.length }} / 4</small></div>
              <div v-for="ch in channels" :key="ch.id" class="channel-control" :class="{ off: !ch.enabled }">
                <span class="channel-swatch" :style="{ background: ch.color }"></span>
                <span class="channel-index">CH{{ ch.id + 1 }}</span>
                <el-input v-model="ch.name" size="small" :disabled="live" maxlength="60" :aria-label="`CH${ch.id+1} 名称`" />
                <el-switch v-model="ch.enabled" size="small" :disabled="live" :aria-label="`CH${ch.id+1} 开关`" />
              </div>
            </section>

            <section v-if="scopeMode !== 'injector'" class="settings-group scope-display-settings">
              <div class="group-heading"><h2>示波显示</h2>
                <el-button link size="small" @click="autoScope">自动适配</el-button>
              </div>
              <div v-if="scopeMode !== 'xy'" class="numeric-fields">
                <div class="field"><label>时基</label>
                  <el-select v-model="scopeDisplay.secondsPerDiv" aria-label="显示时基">
                    <el-option v-for="entry in timeDivOptions" :key="entry.value" :value="entry.value" :label="entry.label" />
                  </el-select>
                </div>
                <div class="field"><label>时间偏移 (格)</label>
                  <el-input-number v-model="scopeDisplay.horizontalShiftDiv" :min="0" :max="50" :step="1" controls-position="right" />
                </div>
              </div>
              <div class="numeric-fields">
                <div class="field"><label>通道</label>
                  <el-select v-model="scopeDisplay.adjustChannel" aria-label="调节通道">
                    <el-option v-for="ch in selected" :key="ch.id" :value="ch.id" :label="'CH' + (ch.id + 1)" />
                  </el-select>
                </div>
                <div class="field"><label>垂直档位</label>
                  <el-select v-model="scopeDisplay.voltsPerDiv[scopeDisplay.adjustChannel]" aria-label="显示电压每格">
                    <el-option v-for="entry in voltageDivOptions" :key="entry.value" :value="entry.value" :label="entry.label" />
                  </el-select>
                </div>
              </div>
              <div class="field"><label>垂直位置 (V)</label>
                <el-input-number v-model="scopeDisplay.centerVolts[scopeDisplay.adjustChannel]"
                  :min="-100" :max="100" :precision="3" :step="0.05" controls-position="right" />
              </div>
              <div class="scope-switches">
                <label><span>网格</span><el-switch v-model="scopeDisplay.showGrid" size="small" /></label>
                <label><span>暂停画面</span><el-switch v-model="scopeDisplay.held" size="small" /></label>
              </div>
            </section>

            <section class="settings-group">
              <h2>记录</h2>
              <div class="field"><label>保存目录</label>
                <div class="path-input"><el-input v-model="form.output" :disabled="live" placeholder="选择记录文件夹" :title="form.output" /><el-button :icon="FolderOpened" :disabled="live" aria-label="选择保存目录" @click="pickFolder('record')" /></div>
              </div>
              <div class="numeric-fields">
                <div class="field"><label>分段时长 <span>s</span></label><el-input-number v-model="form.segmentSeconds" :disabled="live" :min="1" :max="3600" controls-position="right" /></div>
                <div class="field"><label>分段大小 <span>MB</span></label><el-input-number v-model="form.segmentMb" :disabled="live" :min="1" :max="4096" controls-position="right" /></div>
              </div>
            </section>
          </div>
          <div class="capture-actions">
            <div v-if="!live" class="capture-start-row">
              <el-button type="primary" size="large" :icon="VideoPlay" :disabled="!bridgeReady || !nativeAvailable || !rates.length || !selected.length || replaying" @click="beginRecord(true)">开始采集</el-button>
              <el-button size="large" class="display-only-button" :disabled="!bridgeReady || !nativeAvailable || !rates.length || !selected.length || replaying" @click="beginRecord(false)">仅显示</el-button>
            </div>
            <el-button v-else type="danger" size="large" :icon="VideoPause" :loading="stopping" @click="stopRecord">{{ displayOnly ? '停止显示' : '停止并保存' }}</el-button>
            <span v-if="sessionPath && !displayOnly" :title="sessionPath" class="record-location">{{ sessionPath }}</span>
            <span v-else class="action-hint">{{ live ? (displayOnly ? '实时显示 · 不保存' : '正在写入') : '设备就绪后可开始' }}</span>
          </div>
        </aside>
      </div>

      <main v-else-if="page === 'settings'" class="splitter-page injector-settings-page">
        <div class="injector-settings-heading">
          <h2>原厂 CRT 显示重建</h2>
          <p>仅使用 CRT 输出 X Disp / Y Disp / TTLB，不连接高压偏转极板。TTL 有效极性和电平必须由现场工程师确认。</p>
        </div>
        <div class="splitter-layout">
          <section class="split-panel">
            <div class="split-head"><h3>通道映射与 TTL 门控</h3></div>
            <div class="numeric-fields">
              <div class="field"><label>水平 X Disp</label><el-select v-model="injector.xChannel" :disabled="live">
                <el-option v-for="ch in channels" :key="ch.id" :label="`CH${ch.id+1}`" :value="ch.id" />
              </el-select></div>
              <div class="field"><label>纵向 Y Disp</label><el-select v-model="injector.yChannel" :disabled="live">
                <el-option v-for="ch in channels" :key="ch.id" :label="`CH${ch.id+1}`" :value="ch.id" />
              </el-select></div>
              <div class="field"><label>TTLB 模拟输入</label><el-select v-model="injector.ttlChannel" :disabled="live">
                <el-option v-for="ch in channels" :key="ch.id" :label="`CH${ch.id+1}`" :value="ch.id" />
              </el-select></div>
              <div class="field"><label>TTL 模拟阈值 (V)</label><el-input-number v-model="injector.ttlThresholdV" :step="0.1" :precision="3" :min="-20" :max="20" /></div>
            </div>
            <div class="field"><label>TTLB 处理模式（默认未校验）</label>
              <el-select v-model="injector.ttlMode">
                <el-option label="未校验 · 不显示可信轨迹" value="unverified" />
                <el-option label="显示有效 = 高电平（实测确认后）" value="active_high" />
                <el-option label="显示有效 = 低电平（实测确认后）" value="active_low" />
                <el-option label="同步脉冲 · 尚未实现门控" value="sync_pulse" />
              </el-select>
            </div>
            <div v-if="injector.ttlMode === 'unverified'" class="field">
              <label>未校验候选点绘（仅调试）</label>
              <el-segmented v-model="injector.debugCandidate" :options="[
                { label: '隐藏', value: 'none' }, { label: '高候选', value: 'high' },
                { label: '低候选', value: 'low' }, { label: '原始点', value: 'raw' } ]" block />
            </div>
            <div class="field"><label>TTL 延时（采样点，正值读取较晚 TTL）</label>
              <el-input-number v-model="injector.ttlDelaySamples" :disabled="live" :min="-2048" :max="2048" :step="1" controls-position="right" />
            </div>
            <p class="injector-note">TTL 当前仅支持同设备模拟通道同步采集；不假设 J13 TTLB 的电压、极性或是否为电平消隐。更改通道/延时须重新开始录制。</p>
          </section>
          <section class="split-panel">
            <div class="split-head"><h3>固定 XY 标定与余辉</h3></div>
            <div class="numeric-fields">
              <div class="field"><label>X 中心电压 (V)</label><el-input-number v-model="injector.centerXV" :step="0.1" :precision="3" :min="-100" :max="100" /></div>
              <div class="field"><label>Y 中心电压 (V)</label><el-input-number v-model="injector.centerYV" :step="0.1" :precision="3" :min="-100" :max="100" /></div>
              <div class="field"><label>水平比例 (px/V)</label><el-input-number v-model="injector.pixelsPerVX" :min="1" :max="2000" /></div>
              <div class="field"><label>纵向比例 (px/V)</label><el-input-number v-model="injector.pixelsPerVY" :min="1" :max="2000" /></div>
              <div class="field"><label>余辉时间 (s)</label><el-input-number v-model="injector.persistenceSeconds" :min="0.1" :max="15" :precision="1" :step="0.5" /></div>
              <div class="field"><label>点大小 (px)</label><el-input-number v-model="injector.pointSizePx" :min="1" :max="5" /></div>
              <div class="field"><label>亮度</label><el-input-number v-model="injector.brightness" :min="0.2" :max="3" :precision="1" :step="0.2" /></div>
              <div class="field"><label>显示背景</label>
                <el-segmented v-model="injector.background" :options="[{ label: '深色', value: 'dark' }, { label: '白色', value: 'white' }]" block />
              </div>
            </div>
            <div class="injector-switches">
              <el-checkbox v-model="injector.invertX">水平反向</el-checkbox>
              <el-checkbox v-model="injector.invertY">垂直反向</el-checkbox>
            </div>
            <p class="injector-note">中心和比例可在采集中调整；会清空旧坐标的余辉。亮度、点大小和余辉可直接调节，不改动录制数据。</p>
          </section>
        </div>
        <div class="injector-settings-footer">
          <span>TTL 诊断候选不代表工艺合格</span>
          <div class="injector-footer-actions">
            <el-button @click="resetInjectorView">清除余辉</el-button>
            <el-button type="primary" @click="scopeMode = 'injector'; page = 'capture'">返回注入机显示</el-button>
          </div>
        </div>
      </main>
      <main v-else class="splitter-page">
        <div v-if="errorText" class="inline-alert">{{ errorText }}</div>
        <div class="splitter-layout">
          <section class="split-panel">
            <div class="split-head"><h3>输入 / 输出</h3></div>
            <div class="field"><label>采集记录</label><div class="path-input"><el-input v-model="splitter.input" placeholder=".zwraw 文件或记录目录" :title="splitter.input" /><el-button :icon="FolderOpened" aria-label="选择输入" @click="pickInput" /></div></div>
            <div class="field"><label>导出位置</label><div class="path-input"><el-input v-model="splitter.output" placeholder="CSV 保存目录" :title="splitter.output" /><el-button :icon="FolderOpened" aria-label="选择输出目录" @click="pickFolder('export')" /></div></div>
          </section>
          <section class="split-panel">
            <div class="split-head"><h3>导出选项</h3></div>
            <div class="field"><label>通道</label>
              <el-checkbox-group v-model="exportSelections" class="export-channel-list">
                <el-checkbox v-for="ch in channels" :key="ch.id" :value="ch.id"><span class="checkbox-label"><i :style="{ background: ch.color }"></i>CH{{ ch.id + 1 }}</span></el-checkbox>
              </el-checkbox-group>
            </div>
            <div class="numeric-fields"><div class="field"><label>起始帧</label><el-input-number v-model="splitter.start" :min="0" :max="Number.MAX_SAFE_INTEGER" controls-position="right" /></div>
              <div class="field"><label>导出帧数 <span>0 = 全部</span></label><el-input-number v-model="splitter.count" :min="0" :max="Number.MAX_SAFE_INTEGER" controls-position="right" /></div></div>
            <div class="numeric-fields"><div class="field"><label>每份 CSV 帧数</label><el-input-number v-model="splitter.pointsPerFile" :min="256" :max="200000" controls-position="right" /></div>
              <div class="field"><label>单位</label><el-segmented v-model="splitter.unit" :options="['V', 'mV']" block /></div></div>
          </section>
        </div>
        <div class="splitter-footer"><span>zhuru-wave-v1 格式 · 按相同样本帧导出</span><el-button type="primary" size="large" :icon="Download" :loading="exporting" :disabled="!bridgeReady" @click="exportCsv">导出 CSV</el-button></div>
      </main>

      <footer class="app-statusbar"><span class="status-connection" :class="{ ok: bridgeReady && nativeAvailable }"><i></i>{{ bridgeReady && nativeAvailable ? '采集服务已就绪' : '采集服务未连接' }}</span><span v-if="live && !displayOnly && freeDiskGb !== null">剩余 {{ freeDiskGb.toFixed(1) }} GB</span><span>Wave Collector · HT6004BX SDK</span></footer>
    </div>
  </div>
</template>