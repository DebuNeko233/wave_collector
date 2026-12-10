import type { CrtRunConfig } from './injectorConfig'
export interface PlaybackInfo {
  total_frames: number
  rate: number
  channel_mask: number
  segments: number
  bytes: number
  source: 'csv' | 'zwraw'
  capture_index: boolean
  trajectory_links: boolean
  path: string
  names: string[]
}
export interface PlaybackRequest {
  position: number
  count: number
  crt?: CrtRunConfig
}
export interface PlaybackFrame {
  position: number
  start_index: number
  frames: number
  envelope?: Array<Array<[number, number] | null>>
  density?: {
    width?: number
    height?: number
    encoding?: string
    data_base64?: string
    processed?: number
    visible?: number
    blanked?: number
    unknown?: number
    invalid?: number
    out_of_range?: number
    saturated_hits?: number
    display_dropped_frames?: number
    window_mode?: string
    window_seconds?: number
    retained_points?: number
    trajectory_skipped_links?: number
  }
}
