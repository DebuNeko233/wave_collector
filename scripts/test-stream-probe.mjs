import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const native = join(root, 'resources', 'bin',
  process.platform === 'win32' ? 'zw_acq.exe' : 'zw_acq')
function run(args, expected = 0) {
  const p = spawnSync(native, args, { encoding: 'utf8', timeout: 12000 })
  assert.equal(p.status, expected, 'Native stream probe failed:\n' + p.stdout + '\n' + p.stderr)
  return p.stdout.trim().split('\n').filter(Boolean).map(x => JSON.parse(x))
}
const selftest = run(['--mode','stream-selftest'])
assert.equal(selftest[0]?.type, 'stream_selftest')
assert.equal(selftest[0]?.passed, true)
assert.equal(selftest[0]?.hardware_tested, false)
const events = run(['--mode','stream-probe','--source','mock','--stream-mode','scan',
  '--timebase','25','--mask','3','--seconds','2','--poll-ms','20'])
const started = events.find(x => x.type === 'stream_probe_started')
const done = events.find(x => x.type === 'stream_probe_done')
assert.equal(started?.rate_hz, 500)
assert.equal(started?.hardware_continuity_verified, false)
assert.ok(done?.samples > 700 && done?.samples <= 1100, 'Unexpected mock scan samples')
assert.ok(done.sdk_reads > 50)
assert.ok(done.max_poll_gap_ms > 0)
assert.equal(done.hardware_continuity_verified, false)
assert.ok(events.some(x => x.type === 'stream_probe_stats'))
assert.equal(run(['--mode','stream-probe','--stream-mode','roll','--timebase','25'],1)[0].type,'error')
assert.equal(run(['--mode','stream-probe','--timebase','15'],1)[0].type,'error')
console.log('PASS: SDK scan cursor unit cases, mock stream diagnostics, safe timebase restrictions')
