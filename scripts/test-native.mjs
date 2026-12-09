import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
const root = resolve(import.meta.dirname, '..')
const bin = join(root, 'resources', 'bin', process.platform === 'win32' ? 'zw_acq.exe' : 'zw_acq')
const temp = mkdtempSync(join(tmpdir(), 'zw-acq-test-'))
const run = (args) => {
  const p = spawnSync(bin, args, { cwd: root, encoding: 'utf8', timeout: 15000 })
  assert.equal(p.status, 0, `Native failed:\n${p.stdout}\n${p.stderr}`)
  return p.stdout
}
try {
  const probe = JSON.parse(run(['--mode', 'probe']).trim())
  assert.equal(probe.type, 'probe')
  assert.equal(probe.mock, true)
  assert.equal(Object.hasOwn(probe, 'legacy_available'), false, 'legacy wrapper must not be used')
  if (process.platform === 'win32') assert.equal(probe.hantek_sdk_linked, true)
  const logs = run(['--mode','record','--source','mock','--rate','20000','--mask','3','--max-seconds','1','--segment-seconds','1','--segment-mb','1','--output',temp,'--unit','mV','--names','X|Y|x2|y2'])
  const messages = logs.split('\n').map(s => { try { return JSON.parse(s) } catch { return null } }).filter(Boolean)
  const previews = messages.filter(x => x.type === 'preview')
  assert.ok(previews.length, 'Expected realtime preview data')
  for (const packet of previews) {
    assert.ok(Array.isArray(packet.aligned_samples))
    assert.ok(packet.aligned_samples.length > 0 && packet.aligned_samples.length <= 512)
    assert.ok(packet.aligned_samples.every(sample => sample.length === 2 && sample.every(Number.isFinite)))
    assert.equal(packet.data.length, 2)
    assert.ok(packet.data.every(channel => channel.length === 360))
  }
  const start = messages.find(x => x.type === 'started')
  const stop = logs.split('\n').map(s => { try { return JSON.parse(s) } catch { return null } }).find(x => x?.type === 'stopped')
  assert.ok(start?.folder && stop?.written > 0)
  assert.equal(stop.captured, stop.written)
  for (const p of previews) {
    assert.equal(p.ttl_aligned.length, p.aligned_samples.length)
    assert.ok(p.ttl_aligned.every(v => v === null), 'CH3 disabled: TTL must be unknown, not fake zero')
  }
  const files = readdirSync(start.folder).filter(f => f.endsWith('.zwraw'))
  assert.ok(files.length >= 1)
  const samplePreview = previews[0]
  const stride = Math.ceil(samplePreview.frames / 512)
  const rawFile = readFileSync(join(start.folder, files[0]))
  for (let i = 0; i < Math.min(samplePreview.aligned_samples.length, 10); ++i) {
    const index = samplePreview.start_index + i * stride
    const byteOffset = 64 + index * 2 * 4
    assert.ok(byteOffset + 8 <= rawFile.length)
    assert.ok(Math.abs(rawFile.readFloatLE(byteOffset) - samplePreview.aligned_samples[i][0]) < 1e-6)
    assert.ok(Math.abs(rawFile.readFloatLE(byteOffset + 4) - samplePreview.aligned_samples[i][1]) < 1e-6)
  }
  const metadata = JSON.parse(readFileSync(join(start.folder,'metadata.json'),'utf8'))
  assert.equal(metadata.channel_mask, 3)
  assert.equal(metadata.canonical_unit, 'V')
  assert.equal(metadata.total_frames, stop.written)
  const exportDir = join(temp, 'export')
  const exp = run(['--mode','export','--input',start.folder,'--output',exportDir,'--mask','3','--unit','mV','--points-per-file','2000','--start','0','--count','5000'])
  assert.match(exp, /export_done/)
  const csvFiles = readdirSync(exportDir).filter(f => f.endsWith('.csv'))
  assert.equal(csvFiles.length, 3)
  const first = readFileSync(join(exportDir, csvFiles[0]),'utf8')
  assert.ok(first.startsWith('meta_key,meta_value,sample_index,X1,Y1\n'))
  assert.match(first, /sample_rate_hz,20000/)
  assert.match(first, /amplitude_unit,mV/)
  assert.match(first, /\n,,0,[\d.-]+,[\d.-]+/)
  // Monitor-only mode must use the same hardware/preview pipeline, with ZERO disk output.
  const forbiddenFolder = join(temp, 'monitor_must_not_exist')
  const viewLogs = run(['--mode','view','--source','mock','--rate','20000','--mask','7',
    '--max-seconds','1','--output',forbiddenFolder,
    '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-ttl','2',
    '--crt-gate','high','--crt-width','800','--crt-height','500'])
  const viewEvents = viewLogs.split('\n').filter(Boolean).map(line => JSON.parse(line))
  const viewStart = viewEvents.find(event => event.type === 'started')
  const viewEnd = viewEvents.find(event => event.type === 'stopped')
  assert.equal(viewStart?.display_only, true)
  assert.equal(viewStart?.folder, '')
  assert.equal(viewEnd?.display_only, true)
  assert.equal(viewEnd?.folder, '')
  assert.ok(viewEnd?.captured > 0)
  assert.equal(viewEnd?.written, 0)
  assert.ok(viewEvents.some(event => event.type === 'crt_density'))
  assert.ok(viewEvents.some(event => event.type === 'preview'))
  assert.ok(!existsSync(forbiddenFolder), 'Monitor-only mode must not create any directory or raw file')
  // CH3 analog TTL: verify integer offset is applied before 512-point decimation.
  const ttlLogs = run(['--mode','record','--source','mock','--rate','20000','--mask','7',
    '--max-seconds','1','--segment-seconds','1','--segment-mb','1',
    '--output',temp,'--unit','mV','--names','X|Y|TTLB|CH4',
    '--display-ttl-channel','2','--display-ttl-delay','3'])
  const ttlMessages = ttlLogs.split('\n').map(line => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
  const ttlStarted = ttlMessages.find(x => x.type === 'started')
  const ttlPreview = ttlMessages.find(x => x.type === 'preview' && x.ttl_aligned?.length)
  assert.ok(ttlStarted?.folder && ttlPreview)
  const ttlRaw = readFileSync(join(ttlStarted.folder,
    readdirSync(ttlStarted.folder).find(f => f.endsWith('.zwraw'))))
  const step = Math.ceil(ttlPreview.frames / 512)
  for (let i = 0; i < Math.min(8, ttlPreview.ttl_aligned.length); i++) {
    const index = ttlPreview.start_index + i * step + 3
    const offset = 64 + index * 3 * 4 + 2 * 4
    assert.ok(offset + 4 <= ttlRaw.length)
    assert.ok(Math.abs(ttlRaw.readFloatLE(offset) - ttlPreview.ttl_aligned[i]) < 1e-6,
      'TTL preview must use exact aligned raw ADC frame + calibrated delay')
  }
  console.log('PASS: mock recording, aligned XY/TTL integer-delay previews, raw storage, CSV export')
} finally { rmSync(temp, { recursive: true, force: true }) }
