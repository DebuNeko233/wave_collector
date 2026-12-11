import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync, spawn } from 'node:child_process'
import assert from 'node:assert/strict'

const root = resolve(import.meta.dirname, '..')
const bin = join(root, 'resources', 'bin', process.platform === 'win32' ? 'zw_acq.exe' : 'zw_acq')
const tmp = mkdtempSync(join(tmpdir(), 'zw-crt-replay-'))
const run = (args, expected = 0) => {
  const process = spawnSync(bin, args, { encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024 })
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

  // Full-fidelity CRT replay must scan ALL 16,384 samples, not just 512 per packet.
  const full = run(['--mode','replay-injector','--input',csvPath,
    '--display-ttl-channel','2','--crt-enabled','1','--crt-x','0','--crt-y','1',
    '--crt-ttl','2','--crt-gate','high','--crt-threshold','2.5',
    '--crt-width','800','--crt-height','500','--max-packets','2'])
  assert.equal(full.find(x => x.type === 'replay_started')?.crt_density_active, true)
  const densityPackets = full.filter(x => x.type === 'crt_density')
  assert.ok(densityPackets.length >= 2)
  const latest = densityPackets.at(-1)
  const expectedVisible = Array.from({ length: 16384 }, (_, i) =>
    i % 60 >= 20 ? 1 : 0).reduce((a, b) => a + b, 0)
  assert.equal(latest.processed, 16384)
  assert.equal(latest.visible, expectedVisible)
  assert.equal(latest.blanked, 16384 - expectedVisible)
  assert.equal(latest.unknown, 0)
  assert.equal(latest.out_of_range, 0)
  let rasterHits = 0
  for (const p of densityPackets) {
    const bytes = Buffer.from(p.data_base64, 'base64')
    if (p.encoding === 'sparse_u32_u16') {
      assert.equal(bytes.length % 6, 0)
      for (let j = 0; j < bytes.length; j += 6) {
        assert.ok(bytes.readUInt32LE(j) < p.width * p.height)
        rasterHits += bytes.readUInt16LE(j + 4)
      }
    } else {
      assert.equal(p.encoding, 'dense_u16')
      assert.equal(bytes.length, p.width * p.height * 2)
      for (let j = 0; j < bytes.length; j += 2)
        rasterHits += bytes.readUInt16LE(j)
    }
  }
  assert.equal(rasterHits, expectedVisible,
    'Every gated raw sample must contribute exactly once to spatial histogram')



  // Rolling density snapshots replace the previous raster. Independently
  // compute every expected retained sample and its pixel from source CSV.
  const decodeWindow = packet => {
    assert.ok(packet && packet.window_mode)
    const raw = Buffer.from(packet.data_base64, 'base64')
    const dense = packet.encoding.startsWith('dense_')
    const age = packet.encoding.endsWith('_age8')
    const step = (dense ? 4 : 8) + (age ? 1 : 0)
    assert.equal(raw.length % step, 0)
    if (dense) assert.equal(raw.length, packet.width * packet.height * step)
    const values = new Map()
    for (let i = 0; i < raw.length; i += step) {
      const index = dense ? i / step : raw.readUInt32LE(i)
      assert.ok(index < packet.width * packet.height)
      const count = raw.readUInt32LE(i + (dense ? 0 : 4))
      if (count) values.set(index, count)
    }
    assert.equal(values.size, packet.occupied_pixels)
    assert.equal([...values.values()].reduce((sum,n)=>sum+n,0), packet.in_view_points)
    assert.ok(packet.in_view_points <= packet.retained_points)
    return values
  }
  const windowArgs = ['--mode','replay-injector','--input',csvPath,
    '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-ttl','2',
    '--crt-gate','high','--crt-threshold','2.5',
    '--crt-width','800','--crt-height','500','--max-packets','2']
  const eligible = Array.from({ length: 16384 }, (_,i)=>i).filter(i=>i%60>=20)
  const expectedMap = points => {
    const pixels = new Map()
    for (const i of points) {
      // ADC stores float32, even when CSV contains decimal strings.
      const x = Math.fround((i % 101) / 100), y = Math.fround((i % 151) / 100)
      const pixel = Math.floor(250-y*160)*800+Math.floor(400+x*160)
      pixels.set(pixel,(pixels.get(pixel)||0)+1)
    }
    return pixels
  }
  const countMode = run([...windowArgs,'--crt-window','count','--crt-points','1000'])
  const countFinal = countMode.filter(e=>e.type==='crt_density').at(-1)
  assert.equal(countFinal.processed,16384)
  assert.equal(countFinal.visible,eligible.length)
  assert.equal(countFinal.retained_points,1000)
  assert.deepEqual(decodeWindow(countFinal),expectedMap(eligible.slice(-1000)))
  const timeMode = run([...windowArgs,'--crt-window','time','--crt-points','20000','--crt-seconds','0.02'])
  const timeFinal = timeMode.filter(e=>e.type==='crt_density').at(-1)
  const expectedTime = eligible.filter(i=>i>=16384-2000)
  assert.equal(timeFinal.retained_points,expectedTime.length)
  assert.equal(timeFinal.count_limited,false)
  assert.deepEqual(decodeWindow(timeFinal),expectedMap(expectedTime))
  const phosphor = run([...windowArgs,'--crt-window','phosphor','--crt-points','1000','--crt-seconds','0.1'])
  const phFinal = phosphor.filter(e=>e.type==='crt_density').at(-1)
  assert.ok(phFinal.encoding.endsWith('_age8'))
  assert.equal(phFinal.retained_points,1000)
  assert.equal(phFinal.count_limited,true)
  assert.deepEqual(decodeWindow(phFinal),expectedMap(eligible.slice(-1000)))

  // Ordinary XY needs no TTL channel at all. Hit counts must not saturate at
  // uint16 when many real sample pairs fall on a single display pixel.
  const constantFile = join(tmp,'constant_xy.csv')
  const constantRows = ['timestamp_s,X_V,Y_V']
  for (let i=0; i<70000; ++i) constantRows.push((i/100000).toFixed(6)+',0,0')
  writeFileSync(constantFile,constantRows.join('\n')+'\n')
  const constant = run(['--mode','replay-injector','--input',constantFile,
    '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-gate','raw',
    '--crt-window','count','--crt-points','1000000','--max-packets','2'])
  const constFinal = constant.filter(e=>e.type==='crt_density').at(-1)
  assert.equal(constFinal.processed,70000)
  assert.equal(constFinal.retained_points,70000)
  assert.equal(constFinal.peak_hits,70000)
  assert.deepEqual([...decodeWindow(constFinal).values()],[70000])
  // A large simulated source tests the one-million-point capacity in live
  // monitor mode, not the ADC hardware's physical continuity.
  const stress = run(['--mode','view','--source','mock','--mask','3','--rate','1000000',
    '--max-seconds','3','--crt-enabled','1','--crt-x','0','--crt-y','1',
    '--crt-gate','raw','--crt-window','count','--crt-points','1000000'])
  const stressFinal = stress.filter(e=>e.type==='crt_density').at(-1)
  const stressStopped = stress.find(e=>e.type==='stopped')
  assert.ok(stressFinal.processed>0)
  assert.equal(stressFinal.retained_points,Math.min(1000000,stressFinal.visible))
  assert.equal(stressFinal.processed+stressFinal.display_dropped_frames,stressStopped.captured)
  assert.equal(stressStopped.written,0)
  decodeWindow(stressFinal)
  console.log('PASS: exact rolling count/time/age snapshots, TTL gating, two-channel XY, uint32 counts, million-point live window')

  // CRT energy is separate from ADC hit counts. Connect successive valid visible samples.
  const trajectoryFile = join(tmp, 'trajectory.csv')
  writeFileSync(trajectoryFile, ['timestamp_s,X_V,Y_V,TTL',
    '0,0,0,5','0.001,0.1,0,5','0.002,0.15,0,0',
    '0.003,0.2,0,5','0.004,0.3,0,5','0.005,1,0,5'].join('\n')+'\n')
  const trajectory = run(['--mode','replay-injector','--input',trajectoryFile,
    '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-ttl','2','--crt-gate','high','--crt-threshold','2.5',
    '--crt-window','count','--crt-render','trajectory','--crt-tau','0.2','--crt-px-x','100','--crt-px-y','100'])
  const tr = trajectory.filter(e=>e.type==='crt_density').at(-1)
  assert.equal(tr.retained_points,5)
  assert.equal(tr.in_view_points,5)
  assert.equal(tr.trajectory_skipped_links,1)
  assert.equal(tr.encoding,'sparse_u32_u32_energy')
  const energy = Buffer.from(tr.data_base64,'base64')
  const lit = new Set()
  for(let i=0;i<energy.length;i+=8) if(energy.readUInt32LE(i+4)) lit.add(energy.readUInt32LE(i))
  const at = x => 250*800+x
  assert.ok(lit.has(at(405)), 'adjacent visible samples form a short trajectory')
  assert.ok(lit.has(at(415)), 'known TTL blanking must not break visible trajectory')
  assert.equal(tr.trajectory_bridged_links,1)
  assert.equal(tr.blanked,1)
  assert.equal(tr.trajectory_approximate_links,1)
  assert.ok(lit.has(at(425)), 'next visible run is rendered')
  assert.ok(!lit.has(at(460)), 'long jump must not invent a line')
  console.log('PASS: CRT trajectory energy, TTL continuation, bounded interpolation')
  // The adaptive threshold is defined in volts, not in screen pixels.
  const zoomed = run(['--mode','replay-injector','--input',trajectoryFile,
    '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-ttl','2','--crt-gate','high','--crt-threshold','2.5',
    '--crt-window','count','--crt-render','trajectory','--crt-link','adaptive',
    '--crt-px-x','350','--crt-px-y','350']).filter(e=>e.type==='crt_density').at(-1)
  const energyMap = e => {
    const buf=Buffer.from(e.data_base64,'base64'), map=new Map()
    if(e.encoding==='dense_u32_energy') {
      for(let k=0;k<buf.length;k+=4)if(buf.readUInt32LE(k))map.set(k/4,buf.readUInt32LE(k))
    } else {
      assert.equal(e.encoding,'sparse_u32_u32_energy')
      for(let k=0;k<buf.length;k+=8)if(buf.readUInt32LE(k+4))map.set(buf.readUInt32LE(k),buf.readUInt32LE(k+4))
    }
    return map
  }
  const z=energyMap(zoomed)
  assert.equal(zoomed.trajectory_drawn_links,3)
  assert.equal(zoomed.trajectory_bridged_links,1)
  assert.ok((z.get(at(417))??0)+(z.get(at(417)-800)??0)>500,'35px valid segment must remain visible after zoom')
  assert.ok(z.has(at(450)),'connect successive visible endpoints across TTL blanking')
  assert.ok(!z.has(at(600)),'reject anomalous voltage jump')
  // Legacy .zwraw has no trigger boundary index. Strict stays points, adaptive
  // reconstructs only adjacent plausible samples within the same read block.
  const oldRaw=join(tmp,'legacy_trajectory.zwraw')
  const samples=[0,.1,.2,.3,1]
  const raw=Buffer.alloc(64+samples.length*8)
  raw.write('ZWRAW01',0,'ascii');raw.writeUInt32LE(1,8);raw.writeUInt32LE(3,12)
  raw.writeUInt32LE(2,16);raw.writeUInt32LE(1,20);raw.writeDoubleLE(1000,24)
  raw.writeBigUInt64LE(BigInt(samples.length),40)
  samples.forEach((v,i)=>{raw.writeFloatLE(v,64+i*8);raw.writeFloatLE(0,68+i*8)})
  writeFileSync(oldRaw,raw)
  const oldArgs='frame --play-position 4 --play-count 5 --crt-enabled 1 --crt-x 0 --crt-y 1 --crt-gate raw --crt-window count --crt-render trajectory --crt-px-x 350 '
  const oldPlayback=spawnSync(bin,['--mode','playback','--input',oldRaw],{
    encoding:'utf8',input:oldArgs+'--crt-link strict\n'+oldArgs+'--crt-link adaptive\n'+oldArgs+'--crt-link continuous\nclose\n',
    timeout:15000,maxBuffer:8*1024*1024
  })
  assert.equal(oldPlayback.status,0,oldPlayback.stdout+oldPlayback.stderr)
  const oldEvents=oldPlayback.stdout.trim().split('\n').map(JSON.parse)
  const oldFrames=oldEvents.filter(e=>e.type==='crt_density')
  assert.equal(oldFrames.length,3)
  assert.equal(oldFrames[0].trajectory_drawn_links,0)
  assert.equal(oldFrames[1].trajectory_approximate_links,3)
  assert.ok(energyMap(oldFrames[1]).has(at(417)))
  assert.ok(!energyMap(oldFrames[1]).has(at(600)))
  assert.ok(energyMap(oldFrames[2]).has(at(600)))
  assert.ok(oldFrames.every(e=>e.retained_points===5))
  console.log('PASS: adaptive zoom, visibility floor, legacy approximations and strict fallback')
  // Never bridge a real read/capture block boundary, including when blanked.
  const crossBlockFile=join(tmp,'blank_across_blocks.csv')
  const crossRows=['timestamp_s,X_V,Y_V,TTL']
  for(let i=0;i<8200;i++)crossRows.push((i/1000).toFixed(3)+','+(i<8192?0:.2)+',0,'+(i===8190||i===8193?5:0))
  writeFileSync(crossBlockFile,crossRows.join('\n')+'\n')
  const cross=run(['--mode','replay-injector','--input',crossBlockFile,
    '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-ttl','2','--crt-gate','high','--crt-threshold','2.5',
    '--crt-window','count','--crt-render','trajectory','--crt-link','continuous',
    '--crt-px-x','100','--crt-px-y','100']).filter(e=>e.type==='crt_density').at(-1)
  assert.equal(cross.retained_points,2)
  assert.equal(cross.trajectory_bridged_links,0)
  assert.ok(!energyMap(cross).has(at(410)))
  // Low-active TTL and unknown TTL in a legacy recording; no extra raw hits.
  const gateRaw=join(tmp,'legacy_blanking.zwraw')
  const gateSamples=[[0,0,0],[.1,0,1],[.2,0,0],[.3,0,NaN],[.4,0,0],[.5,0,1],[.6,0,0]]
  const gateBytes=Buffer.alloc(64+gateSamples.length*12)
  gateBytes.write('ZWRAW01',0,'ascii');gateBytes.writeUInt32LE(1,8);gateBytes.writeUInt32LE(7,12)
  gateBytes.writeUInt32LE(3,16);gateBytes.writeUInt32LE(1,20);gateBytes.writeDoubleLE(1000,24)
  gateBytes.writeBigUInt64LE(BigInt(gateSamples.length),40)
  gateSamples.forEach((row,i)=>row.forEach((v,j)=>gateBytes.writeFloatLE(v,64+i*12+j*4)))
  writeFileSync(gateRaw,gateBytes)
  const gatePlayback=spawnSync(bin,['--mode','playback','--input',gateRaw],{
    encoding:'utf8',input:'frame --play-position 6 --play-count 7 --crt-enabled 1 --crt-x 0 --crt-y 1 --crt-ttl 2 --crt-gate low --crt-threshold 0.2 --crt-window count --crt-render trajectory --crt-link continuous --crt-px-x 100 --crt-px-y 100\nclose\n',
    timeout:15000,maxBuffer:8*1024*1024
  })
  assert.equal(gatePlayback.status,0,gatePlayback.stdout+gatePlayback.stderr)
  const gateFrame=gatePlayback.stdout.trim().split('\n').map(JSON.parse).find(e=>e.type==='crt_density')
  assert.equal(gateFrame.retained_points,4)
  assert.equal(gateFrame.blanked,2)
  assert.equal(gateFrame.unknown,1)
  assert.equal(gateFrame.trajectory_bridged_links,2)
  const gateEnergy=energyMap(gateFrame)
  assert.ok(gateEnergy.has(at(410)))
  assert.ok(!gateEnergy.has(at(430)),'unknown TTL must still break trajectory')
  assert.ok(gateEnergy.has(at(450)))
  console.log('PASS: low-active blanking continuation, unknown TTL and block boundary breaks')
  // Fractional X/Y endpoint geometry must survive rasterization. A line at
  // y=250.25 crosses the centers of rows 249 and 250 with 25%/75% coverage.
  const subpixelFile=join(tmp,'subpixel_line.csv')
  writeFileSync(subpixelFile,'timestamp_s,X_V,Y_V\n0,0.0025,-0.0025\n0.001,0.2025,-0.0025\n')
  const subArgs=['--mode','replay-injector','--input',subpixelFile,'--crt-enabled','1','--crt-x','0','--crt-y','1',
    '--crt-gate','raw','--crt-window','count','--crt-render','trajectory','--crt-link','continuous',
    '--crt-px-x','100','--crt-px-y','100','--crt-aa','1']
  const subFrame=run(subArgs).filter(e=>e.type==='crt_density').at(-1)
  const sub=energyMap(subFrame)
  const lower=sub.get(at(410))??0, upper=sub.get(at(410)-800)??0
  assert.ok(lower>0&&upper>0)
  assert.ok(Math.abs(lower/(lower+upper)-.75)<.005,'preserve fractional Y rather than quantizing it')
  assert.equal(subFrame.retained_points,2)
  const clippedFile=join(tmp,'clipped_line.csv')
  writeFileSync(clippedFile,'timestamp_s,X_V,Y_V\n0,-5,-0.0025\n0.001,5,-0.0025\n')
  const clipArgs=[...subArgs];clipArgs[clipArgs.indexOf(subpixelFile)]=clippedFile
  const clipFrame=run(clipArgs).filter(e=>e.type==='crt_density').at(-1)
  const clipped=energyMap(clipFrame)
  assert.equal(clipFrame.in_view_points,0,'clipped interpolation is not a measured hit')
  assert.equal(clipFrame.retained_points,2)
  assert.equal(clipFrame.trajectory_drawn_links,1)
  assert.ok(clipped.has(at(0))&&clipped.has(at(799))&&clipped.has(at(400)))
  assert.ok(!clipped.has(at(400)+800),'no fake extra row')
  // Point mode remains an exact measurement histogram, with no subpixel synthesis.
  const pointArgs=[...subArgs];pointArgs[pointArgs.indexOf('trajectory')]='points'
  const pointFrame=run(pointArgs).filter(e=>e.type==='crt_density').at(-1)
  assert.equal(decodeWindow(pointFrame).size,2)
  assert.equal(pointFrame.in_view_points,2)
  console.log('PASS: subpixel coverage, viewport clipping and unchanged raw point histogram')

  // Persistent playback protocol: two seeks in one native process.
  const playback = spawnSync(bin,['--mode','playback','--input',csvPath],{
    encoding:'utf8',input:'frame --play-position 100 --play-count 25\nframe --play-position 10 --play-count 3\nclose\n',
    timeout:15000,maxBuffer:8*1024*1024
  })
  assert.equal(playback.status,0,playback.stdout+playback.stderr)
  const playbackEvents=playback.stdout.trim().split('\n').map(JSON.parse)
  assert.equal(playbackEvents[0].type,'play_open')
  assert.equal(playbackEvents[0].total_frames,16384)
  const sought=playbackEvents.filter(e=>e.type==='play_frame')
  assert.deepEqual(sought.map(e=>[e.position,e.start_index,e.frames]),[[100,76,25],[10,8,3]])
  const played=playbackEvents.filter(e=>e.type==='play_envelope')
  assert.equal(played[1].data[0].length,3)
  assert.ok(Math.abs(played[1].data[0][0][0]-.08)<1e-6)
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
  const rawPlayback=spawnSync(bin,['--mode','playback','--input',record.folder],{
    encoding:'utf8',input:'frame --play-position 100 --play-count 50 --crt-enabled 1 --crt-x 0 --crt-y 1 --crt-gate raw --crt-window count --crt-render trajectory\nclose\n',
    timeout:15000,maxBuffer:8*1024*1024
  })
  assert.equal(rawPlayback.status,0,rawPlayback.stdout+rawPlayback.stderr)
  const rawEvents=rawPlayback.stdout.trim().split('\n').map(JSON.parse)
  assert.equal(rawEvents[0].capture_index,true)
  assert.equal(rawEvents.find(e=>e.type==='crt_density').retained_points,50)
  assert.equal(rawEvents.find(e=>e.type==='play_frame').start_index,51)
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
  const recorder = run(['--mode','record','--source','mock','--rate','20000',
    '--mask','7','--max-seconds','1','--segment-seconds','2','--segment-mb','2',
    '--output',tmp,'--names','X|Y|TTLB|CH4',
    '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-ttl','2',
    '--crt-gate','high','--crt-threshold','0',
    '--crt-width','800','--crt-height','500'])
  const stopped = recorder.find(x => x.type === 'stopped')
  const final = recorder.filter(x => x.type === 'crt_density').at(-1)
  assert.equal(recorder.find(x => x.type === 'started').crt_density_active, true)
  assert.ok(final && stopped)
  assert.equal(final.processed + final.display_dropped_frames, stopped.captured,
    'Recording must account for every acquired frame on the display side')
  assert.ok(recorder.some(x => x.type === 'stats' && x.disk_free_bytes > 0))


  // Reconfigure display while the C++ recorder runs. No hardware connection,
  // no stopped recording, and no mixing different pixel-map generations.
  const dynamic = await new Promise((resolve, reject) => {
    const child = spawn(bin, ['--mode','record','--source','mock','--rate','20000',
      '--mask','7','--max-seconds','3','--segment-seconds','5','--segment-mb','2',
      '--output',tmp,'--names','X|Y|TTLB|CH4',
      '--crt-enabled','1','--crt-x','0','--crt-y','1','--crt-ttl','2',
      '--crt-gate','high','--crt-width','800','--crt-height','500',
      '--crt-window','count','--crt-points','20000'],
      { cwd: root, windowsHide: true, stdio: ['pipe','pipe','pipe'] })
    const events = []
    let buffer = '', stderr = '', requested = false, shrunk = false
    const timer = setTimeout(() => { child.kill(); reject(new Error('CRT live update timeout')) }, 10000)
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.stdout.on('data', chunk => {
      buffer += String(chunk)
      let at
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).trim()
        buffer = buffer.slice(at + 1)
        if (!line) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        events.push(message)
        if (message.type === 'started' && !requested) {
          requested = true
          child.stdin.write(
            'crt --crt-enabled 1 --crt-x 0 --crt-y 1 --crt-ttl 2 --crt-delay 0' +
            ' --crt-width 800 --crt-height 500 --crt-center-x 0.5 --crt-center-y -0.25' +
            ' --crt-px-x 240 --crt-px-y 240 --crt-gate low --crt-threshold 0.2' +
            ' --crt-invert-x 0 --crt-invert-y 0 --crt-window count --crt-points 20000 --crt-request 1\n')
        } else if (message.type === 'crt_density' && message.generation === 1 &&
                   message.retained_points > 1000 && !shrunk) {
          shrunk = true
          child.stdin.write(
            'crt --crt-enabled 1 --crt-x 0 --crt-y 1 --crt-ttl 2 --crt-delay 0' +
            ' --crt-width 800 --crt-height 500 --crt-center-x 0.1 --crt-center-y -0.1' +
            ' --crt-px-x 180 --crt-px-y 180 --crt-gate low --crt-threshold 0.2' +
            ' --crt-window count --crt-points 1000 --crt-request 2\n')
        }
      }
    })
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error('Live CRT test exited ' + code + ': ' + stderr))
      else resolve(events)
    })
  })
  assert.ok(dynamic.some(e => e.type === 'crt_reconfigured' && e.generation === 1))
  assert.ok(dynamic.some(e => e.type === 'crt_density' && e.generation === 1))
  const afterShrink = dynamic.filter(e=>e.type==='crt_density'&&e.generation===2)
  assert.ok(afterShrink.length, 'Live point-budget shrink must be acknowledged')
  assert.ok(afterShrink.every(e=>e.request_id===2&&e.retained_points<=1000))
  assert.equal(afterShrink.at(-1).retained_points,1000)
  decodeWindow(afterShrink.at(-1))
  const dynamicStop = dynamic.find(e => e.type === 'stopped')
  assert.ok(dynamicStop && dynamicStop.written === dynamicStop.captured)

  console.log('PASS: CRT all-sample histogram, exact TTL gating, native recording, CSV/zwraw replay')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
