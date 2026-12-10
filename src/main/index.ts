import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, writeFileSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CrtRunConfig } from '../shared/injectorConfig'
import type { PlaybackInfo, PlaybackRequest, PlaybackFrame } from '../shared/playback'
import { defaultHardwareRanges, validHardwareRanges } from '../shared/hardwareRanges'

const dirname = path.dirname(fileURLToPath(import.meta.url))
let window: BrowserWindow | null = null
let recorder: ChildProcessWithoutNullStreams | null = null
let quitting = false
let recording = false
let monitorOnly = false

type RecordingConfig = {
  source: 'mock' | 'hantek'
  output: string
  mask: number
  rate: number
  segmentSeconds: number
  segmentMb: number
  unit: 'V' | 'mV'
  names: string[]
  rangeIndices?: number[]
  injector?: CrtRunConfig
  cloud?: CrtRunConfig
}
type ExportConfig = {
  input: string
  output: string
  mask: number
  start: number
  count: number
  pointsPerFile: number
  unit: 'V' | 'mV'
}
function crtFlags(cfg: CrtRunConfig): string[] {
  const gate = cfg.ttlMode === 'active_high' ? 'high' :
    cfg.ttlMode === 'active_low' ? 'low' :
    cfg.ttlMode === 'sync_pulse' ? 'pulse' :
    cfg.debugCandidate === 'high' ? 'high' :
    cfg.debugCandidate === 'low' ? 'low' :
    cfg.debugCandidate === 'raw' ? 'raw' : 'unverified'
  const finite = (v: number, lo: number, hi: number, key: string): string => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi)
      throw new Error(key + ' 参数不合法')
    return String(v)
  }
  const mode = cfg.windowMode ?? 'legacy'
  if (!['legacy','count','time','phosphor'].includes(mode))
    throw new Error('无效的点云保留方式')
  const render = cfg.renderMode ?? 'points'
  if (!['points','trajectory'].includes(render)) throw new Error('无效的轨迹渲染方式')
  const link = cfg.trajectoryLinkPolicy ?? 'strict'
  if (!['strict','adaptive','continuous'].includes(link)) throw new Error('无效的轨迹连接策略')
  return ['--crt-enabled', '1',
    '--crt-x', String(numeric(cfg.xChannel, 0, 3, 'CRT X')),
    '--crt-y', String(numeric(cfg.yChannel, 0, 3, 'CRT Y')),
    '--crt-ttl', String(numeric(cfg.ttlChannel, 0, 3, 'CRT TTL')),
    '--crt-delay', String(numeric(cfg.ttlDelaySamples, -2048, 2048, 'TTL 延迟')),
    '--crt-width', String(numeric(cfg.rasterWidth ?? 800, 160, 960, '显示宽度')),
    '--crt-height', String(numeric(cfg.rasterHeight ?? 500, 160, 640, '显示高度')),
    '--crt-threshold', finite(cfg.ttlThresholdV, -100, 100, 'TTL 阈值'),
    '--crt-center-x', finite(cfg.centerXV, -100, 100, 'X 中心'),
    '--crt-center-y', finite(cfg.centerYV, -100, 100, 'Y 中心'),
    '--crt-px-x', finite(cfg.pixelsPerVX, 1, 2000, 'X 比例'),
    '--crt-px-y', finite(cfg.pixelsPerVY, 1, 2000, 'Y 比例'),
    '--crt-invert-x', cfg.invertX ? '1' : '0',
    '--crt-invert-y', cfg.invertY ? '1' : '0',
    '--crt-gate', gate,
    '--crt-window', mode,
    '--crt-render', render,
    '--crt-tau', finite(cfg.trajectoryTauSeconds ?? .2, .02, 15, '轨迹余辉'),
    '--crt-dwell', cfg.trajectoryDwell === false ? '0' : '1',
    '--crt-link', link,
    '--crt-aa', cfg.trajectoryAntialias === false ? '0' : '1',
    '--crt-floor', cfg.trajectoryVisibilityFloor === false ? '0' : '1',
    '--crt-points', String(numeric(cfg.pointLimit ?? 100000, 1000, 1000000, '点数上限')),
    '--crt-seconds', finite(cfg.windowSeconds ?? 2.5, .001, 60, '保留时间'),
    '--crt-clear', String(numeric(cfg.clearToken ?? 0, 0, 2147483647, '清屏序号')),
    '--crt-request', String(numeric(cfg.requestId ?? 0, 0, 2147483647, '显示请求序号')),
    '--crt-active', cfg.active === false ? '0' : '1']
}
const nativePath = (): string => {
  const filename = process.platform === 'win32' ? 'zw_acq.exe' : 'zw_acq'
  return app.isPackaged
    ? path.join(process.resourcesPath, 'bin', filename)
    : path.join(app.getAppPath(), 'resources', 'bin', filename)
}
const numeric = (n: unknown, min: number, max: number, name: string): number => {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 必须在 ${min}～${max} 范围内`)
  return n
}
const requirePath = (s: unknown, key: string): string => {
  if (typeof s !== 'string' || !s.trim()) throw new Error(`${key} 不能为空`)
  return path.resolve(s)
}
// Full density snapshots are replaceable. Keep at most one in-flight frame
// and one newest waiting frame, even when the renderer is slow or frozen.
let snapshotSerial = 0
let snapshotInFlight = 0
let pendingSnapshot: object | null = null
function flushSnapshot() {
  if (snapshotInFlight || !pendingSnapshot || !window || window.isDestroyed()) return
  const next = pendingSnapshot
  pendingSnapshot = null
  snapshotInFlight = ++snapshotSerial
  window.webContents.send('acq:event', { ...next, transport_id: snapshotInFlight })
}
const event = (payload: object): void => {
  if (!window || window.isDestroyed()) return
  const info = payload as { type?: string, window_mode?: string }
  if (info.type === 'connecting' || info.type === 'started' || info.type === 'replay_started') {
    pendingSnapshot = null
    snapshotInFlight = 0
  }
  if (info.type === 'crt_density' && info.window_mode) {
    pendingSnapshot = payload
    flushSnapshot()
  } else {
    if (info.type === 'crt_reconfigured') pendingSnapshot = null
    window.webContents.send('acq:event', payload)
  }
}
function parseLines(child: ChildProcessWithoutNullStreams, cb: (x: any) => void): void {
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (text: string) => {
    stdout += text
    // A 960x640 uint32+age snapshot can exceed 4 MB after Base64.
    // Limit each complete line, not the sum of several messages in one chunk.
    const maxLine = 5_000_000
    let pos: number
    while ((pos = stdout.indexOf('\n')) !== -1) {
      const line = stdout.slice(0, pos).trim()
      stdout = stdout.slice(pos + 1)
      if (!line) continue
      if (line.length > maxLine) {
        cb({ type: 'error', message: '采集进程输出过大' })
        continue
      }
      try { cb(JSON.parse(line)) } catch { cb({ type: 'error', message: `采集进程返回非法数据: ${line.slice(0, 160)}` }) }
    }
    if (stdout.length > maxLine) {
      cb({ type: 'error', message: '采集进程输出过大' })
      stdout = ''
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (text: string) => cb({ type: 'log', message: text.slice(0, 4000) }))
}
function runNative(args: string[], listener: (x: any) => void): Promise<number> {
  const exe = nativePath()
  if (!existsSync(exe)) return Promise.reject(new Error(`找不到原生采集程序 ${exe}，请先运行 pnpm build:native`))
  return new Promise((resolve, reject) => {
    const cp = spawn(exe, args, { cwd: path.dirname(exe), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let resolved = false
    parseLines(cp, listener)
    cp.on('error', error => { if (!resolved) { resolved = true; reject(error) } })
    cp.on('close', code => {
      if (!resolved) { resolved = true; resolve(code ?? 1) }
    })
  })
}
// Separate pull-driven process: at most one frame response in flight.
type PlaybackSession = {
  child: ChildProcessWithoutNullStreams
  info?: PlaybackInfo
  rejectOpen?: (e: Error) => void
  pending?: { resolve: (v: PlaybackFrame) => void, reject: (e: Error) => void,
    envelope?: PlaybackFrame['envelope'], density?: PlaybackFrame['density'] }
}
let playback: PlaybackSession | null = null
function closePlayback(reason = '回放已关闭') {
  const s = playback
  playback = null
  if (!s) return
  const error = new Error(reason)
  s.rejectOpen?.(error)
  s.pending?.reject(error)
  s.child.kill()
}
function playbackNames(input: string): string[] {
  const fallback = ['CH1','CH2','CH3','CH4']
  try {
    const dir = statSync(input).isDirectory() ? input : path.dirname(input)
    const file = path.join(dir, 'metadata.json')
    if (statSync(file).size > 1024 * 1024) return fallback
    const names: unknown = JSON.parse(readFileSync(file, 'utf8')).channel_names
    if (Array.isArray(names) && names.length === 4 &&
        names.every(n => typeof n === 'string' && n.length > 0 && n.length <= 60)) return names
  } catch { /* Older sessions may not have metadata. */ }
  return fallback
}
function playbackCalibration(input: string): unknown {
  try {
    // Avoid applying a nearby sidecar to an unrelated CSV.
    if (!statSync(input).isDirectory() && path.extname(input).toLowerCase() !== '.zwraw') return undefined
    const dir = statSync(input).isDirectory() ? input : path.dirname(input)
    const file = path.join(dir, 'crt_display_settings.json')
    if (statSync(file).size > 64 * 1024) return undefined
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data && data.format === 'nv6200a-crt-display-v1' ? data : undefined
  } catch { return undefined }
}
function openPlayback(input: string): Promise<PlaybackInfo> {
  if (recording || recorder) return Promise.reject(new Error('请先停止采集'))
  const exe = nativePath()
  if (!existsSync(exe)) return Promise.reject(new Error('原生程序未编译'))
  closePlayback()
  return new Promise((resolve, reject) => {
    const child = spawn(exe, ['--mode','playback','--input',input], {
      cwd: path.dirname(exe), windowsHide: true, stdio: ['pipe','pipe','pipe'] })
    const session: PlaybackSession = { child, rejectOpen: reject }
    playback = session
    const fail = (message: string) => {
      if (playback !== session) return
      closePlayback(message)
    }
    child.on('error', e => fail(e.message))
    child.stdin.on('error', e => fail(e.message))
    child.on('close', code => fail('回放进程已退出 (' + code + ')'))
    parseLines(child, payload => {
      if (playback !== session) return
      if (payload.type === 'play_open') {
        session.info = { ...payload, path: input, names: playbackNames(input), calibration: playbackCalibration(input) } as PlaybackInfo
        session.rejectOpen = undefined
        resolve(session.info)
      } else if (payload.type === 'error') fail(String(payload.message || '回放错误'))
      else if (payload.type === 'play_error') {
        const pending = session.pending
        session.pending = undefined
        pending?.reject(new Error(String(payload.message || '读取失败')))
      } else if (session.pending) {
        if (payload.type === 'play_envelope') session.pending.envelope = payload.data
        else if (payload.type === 'crt_density') session.pending.density = payload
        else if (payload.type === 'play_frame') {
          const p = session.pending
          session.pending = undefined
          p.resolve({ position: payload.position, start_index: payload.start_index, frames: payload.frames,
            envelope: p.envelope, density: p.density })
        }
      }
    })
  })
}
function requestPlayback(cfg: PlaybackRequest): Promise<PlaybackFrame> {
  const s = playback
  if (!s?.info) throw new Error('未打开录制文件')
  if (s.pending) throw new Error('已有回放帧正在读取')
  const args = ['--play-position', String(numeric(cfg.position, 0, s.info.total_frames - 1, '播放位置')),
    '--play-count', String(numeric(cfg.count, 1, 1000000, '窗口点数'))]
  if (cfg.crt) args.push(...crtFlags(cfg.crt))
  return new Promise((resolve, reject) => {
    s.pending = { resolve, reject }
    s.child.stdin.write('frame ' + args.join(' ') + '\n', error => {
      if (error && playback === s) closePlayback(error.message)
    })
  })
}
const createWindow = (): void => {
  window = new BrowserWindow({
    width: 1450,
    height: 960,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: 'Wave Collector',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  window.once('ready-to-show', () => window?.show())
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) void window.loadURL(devUrl)
  else void window.loadFile(path.join(dirname, '../renderer/index.html'))
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
}
app.whenReady().then(() => {
  ipcMain.on('acq:snapshot-ack', (e, id: number) => {
    if (e.sender !== window?.webContents || id !== snapshotInFlight) return
    snapshotInFlight = 0
    flushSnapshot()
  })
  ipcMain.handle('dialog:directory', async () => {
    const r = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'createDirectory'], title: '选择目录' })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('dialog:input', async () => {
    const r = await dialog.showOpenDialog(window!, { properties: ['openFile', 'openDirectory'], filters: [{ name: '采集数据', extensions: ['zwraw'] }], title: '选择记录文件或整个采集目录' })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('dialog:replay', async () => {
    const r = await dialog.showOpenDialog(window!, {
      properties: ['openFile'],
      filters: [{ name: 'CRT 波形记录', extensions: ['zwraw', 'csv'] }],
      title: '选择已保存的同步 X/Y/TTL 波形'
    })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle('acq:status', () => ({ recording, available: existsSync(nativePath()), platform: process.platform, defaultOutput: path.join(app.getPath('documents'), 'ZhuruWaveRecordings') }))
  ipcMain.handle('acq:capabilities', async (_, source: 'mock' | 'hantek', mask: number) => {
    if (!['mock','hantek'].includes(source)) throw new Error('未知设备源')
    const args = ['--mode', 'capabilities', '--source', source, '--mask', String(numeric(mask, 1, 15, '通道掩码'))]
    const logs: any[] = []
    const code = await runNative(args, x => logs.push(x))
    if (code !== 0) throw new Error(logs.find(x => x.type === 'error')?.message || '读取设备采样档位失败')
    const cap = logs.find(x => x.type === 'capabilities')
    if (!cap || !Array.isArray(cap.rates_hz) || !cap.rates_hz.length) throw new Error('设备未报告有效采样率档位')
    return { rates: cap.rates_hz as number[], recommended: cap.recommended_hz as number,
      note: cap.note as string }
  })
  const beginAcquisition = async (cfg: RecordingConfig, displayOnly: boolean) => {
    if (recorder || recording) throw new Error('已有采集进程运行中')
    if (playback) throw new Error('请先关闭波形回放文件')
    const exe = nativePath()
    if (!existsSync(exe)) throw new Error('原生程序未编译，请运行 pnpm build:native')
    if (!['mock', 'hantek'].includes(cfg.source)) throw new Error('无效的数据源')
    if (!['V', 'mV'].includes(cfg.unit)) throw new Error('无效的电压单位')
    const names = cfg.names
    if (!Array.isArray(names) || names.length !== 4 || names.some(s => typeof s !== 'string' || !s.trim() || s.length > 60 || s.includes('|')))
      throw new Error('请设置四个有效的通道名称，不能使用 |')
    const rangeIndices = cfg.rangeIndices === undefined ? defaultHardwareRanges() : cfg.rangeIndices
    if (!validHardwareRanges(rangeIndices)) throw new Error('无效的硬件量程配置')
    const args = ['--mode', displayOnly ? 'view' : 'record', '--source', cfg.source,
      '--mask', String(numeric(cfg.mask, 1, 15, '通道')),
      '--rate', String(numeric(cfg.rate, 100, 1000000000, '采样率')),
      '--unit', cfg.unit, '--names', names.join('|'),
      '--range-indices', rangeIndices.join(',')]
    if (!displayOnly) args.push(
      '--output', requirePath(cfg.output, '保存目录'),
      '--segment-seconds', String(numeric(cfg.segmentSeconds, 1, 3600, '分段秒数')),
      '--segment-mb', String(numeric(cfg.segmentMb, 1, 4096, '分段大小')))
    if (cfg.injector) {
      args.push('--display-ttl-channel', String(numeric(cfg.injector.ttlChannel, 0, 3, 'TTL 模拟通道')))
      args.push('--display-ttl-delay', String(numeric(cfg.injector.ttlDelaySamples, -2048, 2048, 'TTL 样本偏移')))
    }
    const cloud = cfg.cloud ?? cfg.injector
    if (cloud) {
      const raw = cloud.ttlMode === 'unverified' && cloud.debugCandidate === 'raw'
      const ids = raw ? [cloud.xChannel, cloud.yChannel] :
        [cloud.xChannel, cloud.yChannel, cloud.ttlChannel]
      if (new Set(ids).size === ids.length && ids.every(id => (cfg.mask & (1 << id)) !== 0))
        args.push(...crtFlags(cloud))
    }
    const child = spawn(exe, args, { cwd: path.dirname(exe), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    recorder = child
    recording = true
    monitorOnly = displayOnly
    event({ type: 'connecting' })
    parseLines(child, payload => {
      if (!displayOnly && payload.type === 'started' && cfg.injector && typeof payload.folder === 'string') {
        try {
          // Sidecar is a snapshot of display-only settings; do not modify .zwraw.
          writeFileSync(path.join(payload.folder, 'crt_display_settings.json'),
            JSON.stringify({
              format: 'nv6200a-crt-display-v1',
              channel_clock: 'same HT6004BX ADC device; physical continuity unverified',
              ttl_polarity_hardware_verified: false,
              ttl_polarity_user_selected: ['active_high', 'active_low'].includes(
                String((cfg.injector as { ttlMode?: string }).ttlMode)),
              ...(cfg.injector as object)
            }, null, 2), { encoding: 'utf8', flag: 'wx' })
        } catch (error) {
          event({ type: 'log', message: 'CRT 显示配置存档失败：' + String(error) })
        }
      }
      event(payload)
    })
    child.on('error', e => event({ type:'error', message: e.message }))
    child.on('close', code => {
      recording = false
      recorder = null
      monitorOnly = false
      event({ type: 'process_exit', code })
      if (quitting) app.quit()
    })
    return { started: true }
  }
  ipcMain.handle('acq:record', (_, cfg: RecordingConfig) => beginAcquisition(cfg, false))
  ipcMain.handle('acq:display', (_, cfg: RecordingConfig) => beginAcquisition(cfg, true))
  ipcMain.handle('acq:crt-update', async (_, cfg: CrtRunConfig) => {
    if (!recording || !recorder || !recorder.stdin.writable)
      throw new Error('没有正在运行的采集进程')
    const flags = crtFlags(cfg)
    // Framed ASCII-only, validated numeric arguments, never modify raw ADC/USB settings.
    recorder.stdin.write('crt ' + flags.join(' ') + '\n')
    return { updated: true }
  })
  ipcMain.handle('acq:stop', async () => {
    if (!recorder) return { stopped: true }
    recorder.stdin.write('stop\n')
    return { stopped: false, message: monitorOnly ? '已请求停止实时显示' : '已请求停止，等待数据写盘完成' }
  })
  ipcMain.handle('playback:open', (_, input: string) => openPlayback(requirePath(input, '回放路径')))
  ipcMain.handle('playback:frame', (_, cfg: PlaybackRequest) => requestPlayback(cfg))
  ipcMain.handle('playback:close', () => { closePlayback(); return true })
  ipcMain.handle('acq:replay', async (_, cfg: {
    input: string, ttlChannel: number, ttlDelaySamples: number, injector?: CrtRunConfig
  }) => {
    if (recording) throw new Error('录制期间不能执行离线 CRT 回放')
    const args = ['--mode', 'replay-injector', '--input', requirePath(cfg.input, '回放路径'),
      '--display-ttl-channel', String(numeric(cfg.ttlChannel, 0, 3, 'TTL 通道')),
      '--display-ttl-delay', String(numeric(cfg.ttlDelaySamples, -2048, 2048, 'TTL 样本延时')),
      '--max-packets', '120']
    if (cfg.injector) args.push(...crtFlags(cfg.injector))
    let errorMessage = ''
    const status = await runNative(args, message => {
      if (message.type === 'error') errorMessage = String(message.message || '回放解析失败')
      event(message)
    })
    if (status !== 0) throw new Error(errorMessage || '原始波形回放失败')
    return { complete: true }
  })
  ipcMain.handle('acq:export', async (_, cfg: ExportConfig) => {
    if (!['V','mV'].includes(cfg.unit)) throw new Error('无效输出单位')
    const args = ['--mode','export','--input',requirePath(cfg.input,'输入文件'), '--output',requirePath(cfg.output,'输出目录'),
      '--mask',String(numeric(cfg.mask,1,15,'导出通道')),
      '--start',String(numeric(cfg.start,0,Number.MAX_SAFE_INTEGER,'起始点')),
      '--count',String(numeric(cfg.count,0,Number.MAX_SAFE_INTEGER,'导出数量')),
      '--points-per-file',String(numeric(cfg.pointsPerFile,256,200000,'每份点数')),
      '--unit',cfg.unit]
    const logs: any[] = []
    const code = await runNative(args, x => { logs.push(x); event(x) })
    if (code !== 0) throw new Error(logs.find(x => x.type === 'error')?.message || `分割器返回错误码 ${code}`)
    return logs.find(x => x.type === 'export_done') || { type: 'export_done' }
  })
  createWindow()
})
app.on('window-all-closed', () => app.quit())
app.on('before-quit', evt => {
  closePlayback()
  if (recorder && !quitting) {
    evt.preventDefault()
    quitting = true
    recorder.stdin.write('stop\n')
    event({ type: 'log', message: monitorOnly ? '正在停止实时显示…' : '正在结束录制并写入文件索引…' })
  }
})