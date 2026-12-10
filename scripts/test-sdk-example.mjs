import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const code = readFileSync(resolve(root, 'native/src/hantek_device.h'), 'utf8')
const preview = readFileSync(resolve(root, 'native/src/main.cpp'), 'utf8')
const ui = readFileSync(resolve(root, 'src/renderer/src/App.vue'), 'utf8')

// QTDSO and VCDSO demos initialize sampling before relay/trigger controls.
const calls = [
  'dsoInitHard(deviceIndex_)',
  'dsoHTADCCHModGain(deviceIndex_, 4)',
  'dsoHTSetSampleRate(deviceIndex_, YT_NORMAL',
  'dsoHTSetCHAndTrigger(deviceIndex_',
  'dsoHTSetRamAndTrigerControl(deviceIndex_'
]
let previous = -1
for (const call of calls) {
  const position = code.indexOf(call)
  assert.ok(position > previous, `Expected vendor sample initialization ordering: ${call}`)
  previous = position
}
assert.match(code, /dsoHTStartCollectData\(deviceIndex_,\s*1\)/)
assert.match(code, /dsoHTGetState\(deviceIndex_\)/)
assert.match(code, /state\s*&\s*0x02/)
assert.match(code, /dsoHTGetData\(deviceIndex_/)
assert.match(preview, /\\\"frames\\\"/)
assert.ok(!ui.includes('sidebar-spacer'), 'Old admin dashboard layout still present')
console.log('PASS: QTDSO/VCDSO normal capture sequence, preview frame count, and new instrument layout')
// The hardware selector must reach both SDK settings and the voltage conversion.
assert.match(code, /relay_\.nCHVoltDIV\[ch\] = static_cast<WORD>\(ranges\.at\(ch\)\)/)
assert.match(code, /dsoHTSetCHPos\(deviceIndex_, relay_\.nCHVoltDIV\[ch\], kVPos/)
assert.match(code, /adcVoltsPerCode_\[selected_\[j\]\]/)
assert.match(preview, /device->connect\(requested, mask, ranges\)/)
assert.match(ui, /form\.rangeIndices\[ch\.id\]/)
const rangeModule = readFileSync(resolve(root, 'src/shared/hardwareRanges.ts'), 'utf8')
const tableTs = rangeModule.match(/HARDWARE_VOLTS_PER_DIV = \[([^\]]+)\]/)[1].split(',').map(Number)
const tableCpp = preview.match(/kHardwareVoltsPerDiv\{([^}]+)\}/)[1].split(',').map(Number)
assert.deepEqual(tableTs, tableCpp)
assert.deepEqual(tableTs, [0.002,0.005,0.01,0.02,0.05,0.1,0.2,0.5,1,2,5,10])
assert.match(rangeModule, /DEFAULT_HARDWARE_RANGE = 7/)
assert.match(preview, /kDefaultHardwareRange = 7/)
console.log('PASS: hardware range table, default, SDK configuration and per-channel scaling')
