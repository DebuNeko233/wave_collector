import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname, '..')
const bin = join(root, 'resources', 'bin', process.platform === 'win32' ? 'zw_acq.exe' : 'zw_acq')
const tmp = mkdtempSync(join(tmpdir(), 'zw-crt-replay-'))
const run = (args, expected = 0) => {
  const process = spawnSync(bin, args, { encoding: 'utf8', timeout: 20000 })
  assert.equal(process.status, expected, 'CRT Replay failed: ' + process.stdout + '\n' + process.stderr)
  return process.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line))
}
try {
  const csvPath = join(tmp, 'sample_XYT.csv')
  const rows = ['timestamp_s,X_V,Y_V,TTL']
  for (let i = 0; i < 16384; ++i) {
    rows.push((i / 100000).toFixed(6) + ',' + (i % 101) / 100 + ',' +
      (i % 151) / 100 + ',' + (i % 60 >= 20 ? '5' : '0'))
  }
  writeFileSync(csvPath, rows.join('\r\n') + '\r\n')
  const csv = run(['--mode','replay-injector','--input',csvPath,
    '--display-ttl-channel','2','--display-ttl-delay','3','--max-packets','2'])
  const started = csv.find(x => x.type === 'replay_started')
  assert.equal(started.channel_mask, 7)
  assert.equal(started.ttl_present, true)
  assert.equal(started.total_frames, 16384)
  assert.ok(Math.abs(started.rate - 100000) < .1)
  const packets = csv.filter(x => x.type === 'preview')
  assert.equal(packets.length, 2)
  const packet = packets[0]
  assert.equal(packet.aligned_samples.length, packet.ttl_aligned.length)
  const stride = Math.ceil(packet.frames / 512)
  for (let i = 0; i < Math.min(packet.ttl_aligned.length, 25); i++) {
    const offset = i * stride + 3
    assert.equal(packet.ttl_aligned[i], offset % 60 >= 20 ? 5 : 0)
  }
  assert.equal(csv.find(x => x.type === 'replay_done').packets, 2)

  const missingFile = join(tmp, 'no_ttl.csv')
  writeFileSync(missingFile, 'timestamp_s,X_V,Y_V\n0.000,1,1\n0.001,2,2\n')
  const missing = run(['--mode','replay-injector','--input',missingFile])
  assert.equal(missing.find(x => x.type === 'replay_started').ttl_present, false)

  const noRate = join(tmp, 'without_rate.csv')
  writeFileSync(noRate, 'sample_index,X_V,Y_V,TTL\n0,0,0,0\n1,1,1,1\n')
  const bad = run(['--mode','replay-injector','--input',noRate], 1)
  assert.equal(bad[0].type, 'error')
  assert.match(bad[0].message, /sample rate unknown/)

  const records = run(['--mode','record','--source','mock','--rate','20000','--mask','7',
    '--max-seconds','1','--segment-seconds','2','--segment-mb','2',
    '--output',tmp,'--names','X|Y|TTLB|CH4','--display-ttl-channel','2'])
  const record = records.find(x => x.type === 'started')
  const replay = run(['--mode','replay-injector','--input',record.folder,
    '--display-ttl-channel','2','--display-ttl-delay','3','--max-packets','2'])
  const fromRaw = replay.find(x => x.type === 'replay_started')
  assert.equal(fromRaw.channel_mask, 7)
  assert.equal(fromRaw.ttl_present, true)
  assert.equal(fromRaw.source, 'zwraw')
  assert.ok(replay.find(x => x.type === 'preview').ttl_aligned.length)
  assert.ok(replay.find(x => x.type === 'replay_done').packets <= 2)

  const exportPath = join(tmp, 'export')
  run(['--mode','export','--input',record.folder,'--output',exportPath,'--mask','7',
    '--unit','mV','--points-per-file','20000','--start','0','--count','10000'])
  const exportedFile = join(exportPath, readdirSync(exportPath).find(f => f.endsWith('.csv')))
  const exported = run(['--mode','replay-injector','--input',exportedFile,
    '--display-ttl-channel','2','--max-packets','2'])
  const exStart = exported.find(x => x.type === 'replay_started')
  assert.equal(exStart.channel_mask, 7)
  assert.equal(exStart.ttl_present, true)
  assert.equal(exStart.rate, 20000)
  assert.equal(exported.find(x => x.type === 'replay_done').total_frames, 10000)
  console.log('PASS: CRT timed CSV, zwraw sessions, exported CSV, exact TTL offsets, replay bounds')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
