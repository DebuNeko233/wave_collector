/** HT6004BX SDK vertical range indices, in volts per division (1x input). */
export const HARDWARE_VOLTS_PER_DIV = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10] as const
export const DEFAULT_HARDWARE_RANGE = 7 // 500 mV/div
export function defaultHardwareRanges(): number[] {
  return Array(4).fill(DEFAULT_HARDWARE_RANGE)
}
export function validHardwareRanges(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === 4 &&
    Array.from(value).every(x => typeof x === 'number' && Number.isInteger(x) &&
      x >= 0 && x < HARDWARE_VOLTS_PER_DIV.length)
}
export const hardwareRangeOptions = HARDWARE_VOLTS_PER_DIV.map((volts, value) => ({
  value, label: volts < 1 ? `${volts * 1000} mV/div` : `${volts} V/div`
}))
