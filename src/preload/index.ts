import { contextBridge, ipcRenderer } from 'electron'
import type { CrtRunConfig, PointWindowMode } from '../shared/injectorConfig'
import type { PlaybackInfo, PlaybackRequest, PlaybackFrame } from '../shared/playback'

export type Source = 'mock' | 'hantek'
export type Unit = 'V' | 'mV'
export interface RecordingConfig {
  source: Source
  output: string
  mask: number
  rate: number
  segmentSeconds: number
  segmentMb: number
  unit: Unit
  names: string[]
  /** SDK vertical range indices, in physical CH1–CH4 order. */
  rangeIndices: number[]
  /** Display-only CRT configuration; raw captured data are never TTL-filtered. */
  injector?: CrtRunConfig
  cloud?: CrtRunConfig
}
export interface ExportConfig {
  input: string
  output: string
  mask: number
  start: number
  count: number
  pointsPerFile: number
  unit: Unit
}
export type AcqEvent = {
  type: string
  rate?: number
  folder?: string
  channel_mask?: number
  total_frames?: number
  ttl_present?: boolean
  crt_density_active?: boolean
  display_only?: boolean
  generation?: number
  display_pending_blocks?: number
  display_reset_frames?: number
  disk_free_bytes?: number
  width?: number
  height?: number
  encoding?: 'dense_u16' | 'sparse_u32_u16' | 'dense_u32' | 'sparse_u32_u32' | 'dense_u32_age8' | 'sparse_u32_u32_age8' | 'dense_u32_energy' | 'sparse_u32_u32_energy'
  request_id?: number
  transport_id?: number
  window_mode?: PointWindowMode
  window_seconds?: number
  trajectory_skipped_links?: number
  trajectory_drawn_links?: number
  trajectory_approximate_links?: number
  trajectory_bridged_links?: number
  trajectory_voltage_limit?: number
  retained_points?: number
  in_view_points?: number
  occupied_pixels?: number
  peak_hits?: number
  point_limit?: number
  coverage_s?: number
  count_limited?: boolean
  bounds?: [number, number, number, number]
  /** Bounded Base64 density snapshot or legacy uint16 increment. */
  data_base64?: string
  processed?: number
  visible?: number
  blanked?: number
  unknown?: number
  invalid?: number
  out_of_range?: number
  saturated_hits?: number
  display_dropped_frames?: number
  final?: boolean
  displayed_frames?: number
  packets?: number
  message?: string
  source?: string
  continuity?: string
  captured?: number
  written?: number
  pending_blocks?: number
  elapsed_s?: number
  data?: [number, number][][]
  /** Time-aligned preview samples (<=512 rows, enabled channels in ascending order). */
  aligned_samples?: number[][]
  /** Analog TTL at integer sample_index + configured offset; null when unavailable. */
  ttl_aligned?: Array<number | null>
  frames?: number
  files?: number
  output?: string
  code?: number
}
const api = {
  chooseDirectory: (): Promise<string | null> => ipcRenderer.invoke('dialog:directory'),
  chooseInput: (): Promise<string | null> => ipcRenderer.invoke('dialog:input'),
  chooseReplay: (): Promise<string | null> => ipcRenderer.invoke('dialog:replay'),
  status: (): Promise<{ recording: boolean, available: boolean, platform: string, defaultOutput: string }> => ipcRenderer.invoke('acq:status'),
  capabilities: (source: Source, mask: number): Promise<{rates: number[], recommended: number, note: string}> => ipcRenderer.invoke('acq:capabilities', source, mask),
  record: (cfg: RecordingConfig): Promise<{ started: boolean }> => ipcRenderer.invoke('acq:record', cfg),
  display: (cfg: RecordingConfig): Promise<{ started: boolean }> => ipcRenderer.invoke('acq:display', cfg),
  stop: (): Promise<{ stopped: boolean }> => ipcRenderer.invoke('acq:stop'),
  updateCrt: (cfg: CrtRunConfig):
    Promise<{ updated: boolean }> => ipcRenderer.invoke('acq:crt-update', cfg),
  exportCsv: (cfg: ExportConfig): Promise<{ type: string, files?: number, frames?: number, output?: string }> => ipcRenderer.invoke('acq:export', cfg),
  replay: (cfg: { input: string, ttlChannel: number, ttlDelaySamples: number,
    injector?: CrtRunConfig }): Promise<{ complete: boolean }> =>
    ipcRenderer.invoke('acq:replay', cfg),
  openPlayback: (input: string): Promise<PlaybackInfo> => ipcRenderer.invoke('playback:open', input),
  playbackFrame: (cfg: PlaybackRequest): Promise<PlaybackFrame> => ipcRenderer.invoke('playback:frame', cfg),
  closePlayback: (): Promise<boolean> => ipcRenderer.invoke('playback:close'),
  onEvent: (callback: (event: AcqEvent) => void): (() => void) => {
    const listener = (_: Electron.IpcRendererEvent, event: AcqEvent) => {
      try { callback(event) }
      finally {
        if (typeof event.transport_id === 'number')
          ipcRenderer.send('acq:snapshot-ack', event.transport_id)
      }
    }
    ipcRenderer.on('acq:event', listener)
    return () => ipcRenderer.removeListener('acq:event', listener)
  }
}
contextBridge.exposeInMainWorld('acquisition', api)
export type AcquisitionApi = typeof api