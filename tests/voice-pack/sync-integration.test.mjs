// 语音接线回归（零依赖，mock 宿主 + VM 真跑；全部音频素材由测试在临时 DSH_HOME 程序化合成，不依赖仓库内语音素材或网络）。
//
// 验的是「代码之间接上了」而不是读源码猜：
//   1. 真实 lib/index.js 在 mock 宿主里能挂起来：31 条路由、about.json 仍可用
//      （旧分支删过 WIDGET_FILE_CANDIDATES，上游 aboutPayload 还在用它）；
//   2. 没有语音包时：/voice-packs.json 空清单，真实 whale-voice-runtime.js 加载后不播任何音频；
//   3. 在临时 DSH_HOME 里装上程序化合成的语音包后：注册表/清单/片段路由返回正确字节；
//      真实运行时按文本指纹取到正确 URL；未覆盖的语录文本与未匹配文本都静默；
//   4. 注入顺序：web 的 tapIndex 与桌面端 index-inject 都是「语音运行时先于 widget」，
//      桌面端只推 structured inline script 行（没有 script-src 行）、onerror 吞掉、可重复调用不重复推；
//   5. 新版挂件替换点：上游 v0.4.3 的 playTaskEndSound(opts)/soundClaimOnce/四通道等还在，
//      语录配音在真实渲染后只报告「屏幕上那句」，且只让「每轮任务结束音」打断语音（提问/授权/试听不打断）。
//   6. 语音片段缓存头不是 immutable/长 max-age（同一 id 重建换录音后浏览器必须能拿到新字节）；
//      延迟 digest 期间 interrupt 能取消尚未播出的旧请求、过期 pick 不覆盖新 pick。
//   7. 语音包内 symlink 指向包外文件不会被清单/音频路由回传（pack 根与候选目标都用 realpath 校验）。
//   8. 任务结束音只在确认实际会播后让位语音（空选择 / 空槽 / 去重拒绝不误打断）。
//
// 用法: node tests/voice-pack/sync-integration.test.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { webcrypto, createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-voice-sync-'))
const HOME = path.join(TMP, 'home')
fs.mkdirSync(HOME, { recursive: true })
// 无论断言失败还是提前 process.exit，都只清理本测试 mkdtemp 出来的唯一临时目录
process.once('exit', () => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch (err) {}
})
process.env.DSH_HOME = HOME
process.env.DSHW_TRUSTED_HOSTS = ''
process.env.DSHW_ADMIN_HOSTS = ''

let pass = 0
let fail = 0
const t = async (name, fn) => {
  try { await fn(); pass++; console.log(`  ✓ ${name}`) } catch (e) { fail++; console.log(`  ✗ ${name}\n      ${e.message}`) }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg || 'assertion failed') }
const eq = (a, b, msg) => { if (a !== b) throw new Error((msg || 'not equal') + `: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`) }
const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (cond, msg = 'waitFor', timeoutMs = 1500) => {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout waiting for ' + msg)
    await settle(5)
  }
}
const deferred = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const sha256BufferOf = (bytes) => {
  const d = createHash('sha256').update(Buffer.from(bytes)).digest()
  return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)
}
const sha256Text = (text) => createHash('sha256')
  .update(String(text == null ? '' : text).normalize('NFC').replace(/\s+/g, ' ').trim(), 'utf8')
  .digest('hex')

// —— 程序化合成极小 WAV（8kHz / 16bit / 单声道短音，不改仓库里的任何文件）——
const WAV_SAMPLE_RATE = 8000
function synthWav(freq, ms = 24) {
  const samples = Math.max(1, Math.round(WAV_SAMPLE_RATE * ms / 1000))
  const dataBytes = samples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(WAV_SAMPLE_RATE, 24)
  buf.writeUInt32LE(WAV_SAMPLE_RATE * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / WAV_SAMPLE_RATE) * 12000), 44 + i * 2)
  }
  return buf
}

// —— mock 宿主：捕获路由 / tapIndex / index-inject，并真调用 apply() ——
const routes = new Map()
const injectionListeners = []
const tapIndexers = []
const cleanups = []
const ctx = {
  webServer: {
    register(route) {
      routes.set(route.path, route)
      return () => { routes.delete(route.path) }
    },
    tapIndex(fn) { tapIndexers.push(fn); return () => {} },
  },
  get() { return null },
  on() { return () => {} },
  effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); return d },
  credentials: { resolve: async () => null, set: async () => {}, delete: async () => {} },
  connection: null,
}
const root = {
  effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); return d },
  on(name, fn) {
    if (name === 'webserver/index-inject') injectionListeners.push(fn)
    return () => {}
  },
  inject(deps, cb) { cb(ctx) },
}
const plugin = (await import(pathToFileURL(path.join(ROOT, 'lib/index.js')).href)).default
plugin.apply(root)

// 调一条已注册路由（GET + 回环 Host），返回 { status, headers, body }
async function call(url) {
  const pathname = String(url).split('?')[0]
  const route = routes.get(pathname)
  if (!route) throw new Error('route not registered: ' + pathname)
  let resolveEnd
  const ended = new Promise((r) => { resolveEnd = r })
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers || {} },
    setHeader(k, v) { this.headers[k] = v },
    end(body) { if (body !== undefined) this.body = Buffer.isBuffer(body) ? body : String(body); resolveEnd(this) },
  }
  await route.handler({ url, method: 'GET', headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' } }, res)
  return ended
}
const jsonOf = (r) => JSON.parse(r.body)

await t('mock 宿主：真实 lib/index.js 能挂载并注册 31 条路由', () => {
  eq(routes.size, 31, 'route count')
  for (const p of ['/dsh-whale/voice-packs.json', '/dsh-whale/voice-pack-manifest.json', '/dsh-whale/voice-audio', '/dsh-whale/voice-fragment.wav', '/dsh-whale/voice-runtime.js', '/dsh-whale/widget.js', '/dsh-whale/about.json']) {
    assert(routes.has(p), 'missing route ' + p)
  }
})

await t('about.json 仍可调用（WIDGET_FILE_CANDIDATES 未被合并吃掉）', async () => {
  const r = await call('/dsh-whale/about.json')
  eq(r.statusCode, 200, 'status')
  const j = jsonOf(r)
  assert(j && j.ok === true, 'about.ok')
  assert(j.build && j.build.widget && j.build.widget.found === true, 'widget file not found in about.json')
})

await t('默认无包：/voice-packs.json 为空清单，manifest/audio 404，运行时静默不播', async () => {
  const r = await call('/dsh-whale/voice-packs.json')
  eq(r.statusCode, 200, 'packs status')
  const j = jsonOf(r)
  eq(j.enabled, true, 'enabled')
  eq(j.selectedPackId, null, 'selectedPackId')
  eq(j.packs.length, 0, 'packs')
  eq((await call('/dsh-whale/voice-pack-manifest.json?pack=nope')).statusCode, 404, 'missing pack manifest')
  eq((await call('/dsh-whale/voice-audio?pack=nope&id=x')).statusCode, 404, 'missing pack audio')

  const played = []
  const sandbox = {
    console, Date, Math, Map, Set, Promise, Number, String, Array, Object, Uint8Array, Uint32Array, DataView, TextEncoder, isFinite, encodeURIComponent, setTimeout,
    crypto: { subtle: webcrypto.subtle },
    Audio: class { constructor(src) { this.src = src; this.preload = ''; this.currentTime = 0; this.volume = 1 } play() { played.push(this.src); return Promise.resolve() } pause() {} },
    fetch: async (url) => { const rr = await call(url); return { json: async () => jsonOf(rr) } },
  }
  sandbox.window = sandbox
  const c = vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets/whale-voice-runtime.js'), 'utf8'), c, { filename: 'whale-voice-runtime.js' })
  const api = sandbox.window.__dshWhaleVoice
  assert(!!api, 'runtime not exposed')
  await api.reload()
  api.play({ text: '哦鲸鲸...', volume: 0.9 })
  await settle(20)
  eq(played.length, 0, 'no-pack played count')
  const st = api.getStatus()
  eq(st.utterances, 0, 'utterances')
  eq(st.packId, null, 'packId')
})

await t('voice-runtime.js / widget.js 路由返回真实文件内容', async () => {
  const rt = await call('/dsh-whale/voice-runtime.js')
  eq(rt.statusCode, 200, 'runtime status')
  assert(/javascript/.test(rt.headers['Content-Type'] || ''), 'runtime content-type')
  eq(rt.body, fs.readFileSync(path.join(ROOT, 'assets/whale-voice-runtime.js'), 'utf8'), 'runtime body')
  const wg = await call('/dsh-whale/widget.js')
  eq(wg.statusCode, 200, 'widget status')
  eq(wg.body, fs.readFileSync(path.join(ROOT, 'assets/whale-widget.js'), 'utf8'), 'widget body')
})

// —— 在临时 DSH_HOME 里程序化生成语音包 fixture（清单、注册表、选中配置与合成 WAV；不碰真实用户目录）——
// 4 条合成语录：两条多变体（2 个 / 3 个版本）、两条单版本；每种 WAV 的频率/长度不同，便于核对路由返回的是哪一版。
const PACK_ID = 'demo-pack'
const PACK_LABEL = '合成测试语音包'
const quoteA = '第一句合成语录'
const quoteB = '第二句合成语录'
const quoteC = '第三句三变体合成语录'
const quoteD = '第四句双变体合成语录'
const packUtterances = [
  { id: 'quote.a', text: quoteA, textHash: sha256Text(quoteA), file: 'quote.a.wav', durationMs: 24 },
  { id: 'quote.b', text: quoteB, textHash: sha256Text(quoteB), file: 'quote.b.wav', durationMs: 24 },
  { id: 'quote.c', text: quoteC, textHash: sha256Text(quoteC), file: 'quote.c.wav', durationMs: 24,
    variants: [{ file: 'quote.c.v2.wav', durationMs: 24 }, { file: 'quote.c.v3.wav', durationMs: 24 }] },
  { id: 'quote.d', text: quoteD, textHash: sha256Text(quoteD), file: 'quote.d.wav', durationMs: 24,
    variants: [{ file: 'quote.d.v2.wav', durationMs: 24 }] },
]
const voiceRoot = path.join(HOME, 'whale-voice')
const packDir = path.join(voiceRoot, 'packs', PACK_ID)
fs.mkdirSync(packDir, { recursive: true })
const wavPlan = {
  'quote.a.wav': 440,
  'quote.b.wav': 660,
  'quote.c.wav': 770, 'quote.c.v2.wav': 880, 'quote.c.v3.wav': 990,
  'quote.d.wav': 1100, 'quote.d.v2.wav': 550,
}
for (const [name, freq] of Object.entries(wavPlan)) {
  fs.writeFileSync(path.join(packDir, name), synthWav(freq))
}
const rawMan = {
  schemaVersion: 1,
  packId: PACK_ID,
  label: PACK_LABEL,
  voice: 'synthetic-test-voice',
  engine: 'procedural-wav-fixture',
  format: 'wav',
  sampleRate: WAV_SAMPLE_RATE,
  channels: 1,
  generatedAt: '2026-01-01T00:00:00.000Z',
  utterances: packUtterances,
}
fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(rawMan, null, 1))
fs.writeFileSync(path.join(voiceRoot, 'registry.json'), JSON.stringify({
  schemaVersion: 1, defaultPackId: PACK_ID,
  packs: [{ id: PACK_ID, label: PACK_LABEL, manifest: `packs/${PACK_ID}/manifest.json`, enabled: true }],
}, null, 1))
fs.writeFileSync(path.join(voiceRoot, 'config.json'), JSON.stringify({ enabled: true, packId: PACK_ID }, null, 1))

let manifest = null
await t('装上合成语音包：注册表/清单可用且不泄漏本地路径，片段返回正确字节/别名/404', async () => {
  const r = await call('/dsh-whale/voice-packs.json')
  eq(r.statusCode, 200, 'packs status')
  const j = jsonOf(r)
  eq(j.selectedPackId, PACK_ID, 'selectedPackId')
  eq(j.packs.length, 1, 'packs length')
  eq(j.packs[0].available, true, 'available')
  eq(j.packs[0].utterances, packUtterances.length, 'utterances')

  const mr = await call('/dsh-whale/voice-pack-manifest.json?pack=' + PACK_ID)
  eq(mr.statusCode, 200, 'manifest status')
  manifest = jsonOf(mr)
  eq(manifest.utterances.length, packUtterances.length, 'manifest utterances')
  const asText = JSON.stringify(manifest)
  assert(asText.indexOf(HOME) === -1, 'manifest leaked absolute home path')
  assert(asText.indexOf('.wav') === -1, 'manifest should use extensionless URLs')
  const multis = manifest.utterances.filter((u) => Array.isArray(u.urls) && u.urls.length > 1)
  eq(multis.filter((u) => u.urls.length === 2).length, 1, 'one two-variant utterance')
  eq(multis.filter((u) => u.urls.length === 3).length, 1, 'one three-variant utterance')
  const multi = manifest.utterances.find((u) => u.urls.length === 2)
  assert(!!multi, 'no multi-variant utterance in synthetic pack')
  for (const u of manifest.utterances) {
    assert(/^[0-9a-f]{64}$/.test(u.textHash), 'bad textHash for ' + u.id)
    assert(typeof u.url === 'string' && u.url.indexOf('/dsh-whale/voice-audio?') === 0, 'bad url for ' + u.id)
    assert(Array.isArray(u.urls) && u.urls.length >= 1, 'bad urls for ' + u.id)
  }
  for (const u of manifest.utterances) {
    const src = packUtterances.find((x) => x.id === u.id)
    assert(!!src, 'manifest utterance missing from fixture: ' + u.id)
    eq(u.textHash, sha256Text(src.text), 'textHash for ' + u.id)
    eq(u.urls.length, 1 + ((src.variants && src.variants.length) || 0), 'variant count for ' + u.id)
  }

  const a0 = await call(multi.urls[0])
  const a1 = await call(multi.urls[1])
  eq(a0.statusCode, 200, 'audio status')
  assert(/audio\/wav/.test(a0.headers['Content-Type'] || ''), 'audio content-type')
  eq(a0.headers['Cache-Control'], 'private, no-cache', 'audio cache-control must revalidate (same id can be replaced on pack rebuild)')
  assert(!/immutable|max-age/i.test(a0.headers['Cache-Control'] || ''), 'audio must not be immutable / long max-age')
  eq(a0.body.length, multi.bytes, 'primary bytes')
  assert(a0.body.equals(synthWav(1100)), 'primary response bytes should equal the synthesized WAV')
  eq(a1.statusCode, 200, 'variant status')
  assert(!a0.body.equals(a1.body), 'variant bytes should differ')
  assert(a1.body.equals(synthWav(550)), 'variant response bytes should equal the synthesized v2 WAV')
  const alias = await call(String(multi.urls[0]).replace('/dsh-whale/voice-audio', '/dsh-whale/voice-fragment.wav'))
  eq(alias.statusCode, 200, 'alias status')
  eq(alias.headers['Cache-Control'], 'private, no-cache', 'alias cache-control')
  assert(alias.body.equals(a0.body), 'alias bytes')
  const a2 = await call(manifest.utterances.find((u) => u.urls.length === 3).urls[2])
  eq(a2.statusCode, 200, 'third variant status')
  assert(!a2.body.equals(a0.body) && !a2.body.equals(a1.body), 'third variant bytes should differ from primary/v2')
  assert(a2.body.equals(synthWav(990)), 'third variant response bytes should equal the synthesized v3 WAV')
  const miss = await call(`/dsh-whale/voice-audio?pack=${PACK_ID}&id=no-such-id`)
  eq(miss.statusCode, 404, 'unknown id')
  eq(miss.headers['Cache-Control'], 'no-store', '404 must not be cached')
  eq((await call(`/dsh-whale/voice-audio?pack=${PACK_ID}&id=` + encodeURIComponent('../../../../etc/passwd'))).statusCode, 404, 'path traversal id')
  eq((await call('/dsh-whale/voice-audio?pack=' + encodeURIComponent('../' + PACK_ID) + '&id=' + encodeURIComponent(multi.id))).statusCode, 404, 'path traversal pack')
})

await t('真实运行时 + 真实宿主路由：按文本指纹播对音频；未覆盖的新语录静默；interrupt 生效', async () => {
  const played = []
  const audioEls = []
  const sandbox = {
    console, Date, Math, Map, Set, Promise, Number, String, Array, Object, Uint8Array, Uint32Array, DataView, TextEncoder, isFinite, encodeURIComponent, setTimeout,
    crypto: { subtle: webcrypto.subtle },
    Audio: class {
      constructor(src) { this.src = src; this.preload = ''; this.currentTime = 0; this.volume = 1; this.paused = true; audioEls.push(this) }
      play() { this.paused = false; played.push({ src: this.src, volume: this.volume }); return Promise.resolve() }
      pause() { this.paused = true }
    },
    fetch: async (url) => { const rr = await call(url); return { json: async () => jsonOf(rr) } },
  }
  sandbox.window = sandbox
  const c = vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets/whale-voice-runtime.js'), 'utf8'), c, { filename: 'whale-voice-runtime.js' })
  const api = sandbox.window.__dshWhaleVoice
  const st0 = await api.reload()
  eq(st0.utterances, packUtterances.length, 'runtime utterances')
  eq(st0.packId, PACK_ID, 'runtime packId')
  eq(st0.multiVariant, 2, 'runtime multiVariant')

  const first = manifest.utterances[0]
  // 从合成清单反查原文（publicManifest 不带 text，按 id 查源 manifest）
  const firstRaw = rawMan.utterances.find((u) => u.id === first.id)
  assert(!!firstRaw, 'raw utterance')
  api.play({ text: firstRaw.text, volume: 0.42 })
  await settle(20)
  eq(played.length, 1, 'played count')
  eq(played[0].src, first.url, 'played url')
  eq(played[0].volume, 0.42, 'volume')

  const before = played.length
  api.play({ text: 'token 来!' }) // 上游 v0.4.3 新增语录，合成包里没有音频 → 必须静默
  api.play({ text: '这句话不在包里' })
  await settle(20)
  eq(played.length, before, 'unmatched/missing must stay silent')

  api.interrupt(120)
  const accepted = api.play({ text: firstRaw.text })
  eq(accepted, false, 'play during hold should be rejected')
  await settle(20)
  eq(played.length, before, 'no audio while blocked')
  const st = api.getStatus()
  assert(st.played >= 1, 'status played')
})

await t('运行时：延迟 digest 期间 interrupt（hold 已过期也不补播）→不播放；不打断正常播；过期 pick 不覆盖新 pick', async () => {
  const played = []
  const gates = []
  let gateDigest = false
  const textA = rawMan.utterances[0].text
  const textB = rawMan.utterances[1].text
  const urlA = manifest.utterances[0].url
  const urlB = manifest.utterances[1].url
  assert(textA !== textB && urlA !== urlB, 'need two distinct quotes in synthetic pack')
  const digestStub = (alg, bytes) => {
    if (!gateDigest) return webcrypto.subtle.digest('SHA-256', bytes)
    const d = deferred()
    gates.push({ d, bytes })
    return d.promise
  }
  const sandbox = {
    console, Date, Math, Map, Set, Promise, Number, String, Array, Object, Uint8Array, Uint32Array, DataView, TextEncoder, isFinite, encodeURIComponent, setTimeout,
    crypto: { subtle: { digest: digestStub } },
    Audio: class {
      constructor(src) { this.src = src; this.preload = ''; this.currentTime = 0; this.volume = 1 }
      play() { played.push({ src: this.src, volume: this.volume }); return Promise.resolve() }
      pause() {}
    },
    fetch: async (url) => { const rr = await call(url); return { json: async () => jsonOf(rr) } },
  }
  sandbox.window = sandbox
  const c = vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'assets/whale-voice-runtime.js'), 'utf8'), c, { filename: 'whale-voice-runtime.js' })
  const api = sandbox.window.__dshWhaleVoice
  await api.reload()
  const base = played.length

  // 1) 延迟 digest → interrupt（hold 很短，在 resolve 之前就过期）→ resolve → 仍然不能补播
  gateDigest = true
  eq(api.play({ text: textA, volume: 0.5 }), true, 'play accepted')
  await waitFor(() => gates.length === 1, 'digest gate (interrupt case)')
  api.interrupt(30)
  await settle(70) // hold 已过期
  const g1 = gates.shift()
  g1.d.resolve(sha256BufferOf(g1.bytes))
  await settle(40)
  eq(played.length, base, 'interrupted in-flight play must not start even after hold expires')

  // 2) 不打断：延迟 digest 回来后正常播放
  gateDigest = true
  eq(api.play({ text: textA, volume: 0.5 }), true, 'play accepted 2')
  await waitFor(() => gates.length === 1, 'digest gate (normal case)')
  const g2 = gates.shift()
  g2.d.resolve(sha256BufferOf(g2.bytes))
  await settle(40)
  eq(played.length, base + 1, 'non-interrupted delayed play should play')
  eq(played[played.length - 1].src, urlA, 'non-interrupted delayed play url')

  // 3) 过期 pick 不覆盖新 pick：A 卡在 digest，期间 B 先播，之后 A 的 digest 才回来
  gateDigest = true
  eq(api.play({ text: textA, volume: 0.3 }), true, 'stale play accepted')
  await waitFor(() => gates.length === 1, 'digest gate (stale case)')
  gateDigest = false
  eq(api.play({ text: textB, volume: 0.4 }), true, 'newer play accepted')
  await settle(40)
  eq(played.length, base + 2, 'newer pick should play')
  eq(played[played.length - 1].src, urlB, 'newer pick url')
  const gA = gates.shift()
  gA.d.resolve(sha256BufferOf(gA.bytes))
  await settle(40)
  eq(played.length, base + 2, 'stale pick must not play after newer pick')
  eq(played[played.length - 1].src, urlB, 'stale pick must not override newer pick')

  // 4) hold 结束后新请求恢复正常（interrupt 不会永久封死）
  api.interrupt(20)
  await settle(35)
  gateDigest = false
  eq(api.play({ text: textA, volume: 0.2 }), true, 'play after hold expires accepted')
  await settle(40)
  eq(played.length, base + 3, 'play after hold expires should work')
})

await t('语音注册表：包内 symlink 指向包外文件不会被 manifest/audio 路由回传（真实 symlink；含词法越界）', async () => {
  const registryPath = path.join(voiceRoot, 'registry.json')
  const configPath = path.join(voiceRoot, 'config.json')
  const savedRegistry = fs.readFileSync(registryPath, 'utf8')
  const savedConfig = fs.readFileSync(configPath, 'utf8')
  const evilDir = path.join(voiceRoot, 'packs', 'evil-pack')
  const evilManifestDir = path.join(voiceRoot, 'packs', 'evil-manifest')
  const outsideFile = path.join(TMP, 'outside-secret.wav')
  const secret = Buffer.from('OUTSIDE-SECRET-MUST-NOT-LEAK')
  const inside = Buffer.from('RIFF-inside-wav-bytes')
  fs.mkdirSync(evilDir, { recursive: true })
  fs.mkdirSync(evilManifestDir, { recursive: true })
  fs.writeFileSync(outsideFile, secret)
  fs.writeFileSync(path.join(evilDir, 'inside.wav'), inside)

  let symlinksOk = true
  let symlinkErr = ''
  try {
    fs.symlinkSync(outsideFile, path.join(evilDir, 'escape.wav'), 'file')
    fs.symlinkSync(outsideFile, path.join(evilDir, 'variant-escape.wav'), 'file')
  } catch (err) { symlinksOk = false; symlinkErr = err.code || err.message }

  const utterances = [
    { id: 'valid', text: 'valid', textHash: sha256Text('valid'), file: 'inside.wav', bytes: inside.length },
    { id: 'escape', text: 'escape', textHash: sha256Text('escape'), file: 'escape.wav', bytes: secret.length },
    { id: 'escape-variant', text: 'escape-variant', textHash: sha256Text('escape-variant'), file: 'inside.wav', variants: [{ file: 'variant-escape.wav' }] },
    { id: 'dotdot', text: 'dotdot', textHash: sha256Text('dotdot'), file: '../evil-manifest/manifest.json' },
    { id: 'absolute', text: 'absolute', textHash: sha256Text('absolute'), file: outsideFile },
  ]
  fs.writeFileSync(path.join(evilDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, packId: 'evil-pack', utterances }, null, 1))
  const outsideManifest = path.join(TMP, 'outside-manifest.json')
  fs.writeFileSync(outsideManifest, JSON.stringify({ schemaVersion: 1, packId: 'evil-manifest', utterances: [{ id: 'x', text: 'x', textHash: sha256Text('x'), file: 'x.wav' }] }))
  try { fs.symlinkSync(outsideManifest, path.join(evilManifestDir, 'manifest.json'), 'file') } catch (err) { if (symlinksOk) throw err }
  fs.writeFileSync(registryPath, JSON.stringify({
    schemaVersion: 1, defaultPackId: PACK_ID,
    packs: [
      { id: PACK_ID, label: PACK_LABEL, manifest: `packs/${PACK_ID}/manifest.json`, enabled: true },
      { id: 'evil-pack', label: 'evil', manifest: 'packs/evil-pack/manifest.json', enabled: true },
      { id: 'evil-manifest', label: 'evil-manifest', manifest: 'packs/evil-manifest/manifest.json', enabled: true },
    ],
  }, null, 1))
  try {
    const mr = await call('/dsh-whale/voice-pack-manifest.json?pack=evil-pack')
    eq(mr.statusCode, 200, 'evil-pack manifest status')
    const mj = jsonOf(mr)
    const ids = mj.utterances.map((u) => u.id)
    assert(ids.includes('valid'), 'valid file inside pack must still be kept')
    assert(!ids.includes('escape'), 'symlink pointing outside pack must be rejected')
    assert(!ids.includes('dotdot') && !ids.includes('absolute'), 'lexical path escapes must be rejected')
    const ev = mj.utterances.find((u) => u.id === 'escape-variant')
    assert(!!ev, 'utterance with valid primary and escaping variant should remain playable')
    eq(ev.urls.length, 1, 'escaping symlink variant must be dropped')
    assert(JSON.stringify(mj).indexOf('OUTSIDE') === -1, 'outside content/path must not appear in manifest')
    const vr = await call('/dsh-whale/voice-audio?pack=evil-pack&id=valid')
    eq(vr.statusCode, 200, 'valid inside audio status')
    assert(vr.body.equals(inside), 'valid inside audio bytes')
    const esc = await call('/dsh-whale/voice-audio?pack=evil-pack&id=escape')
    eq(esc.statusCode, 404, 'symlink escape audio must 404')
    assert(String(esc.body).indexOf('OUTSIDE') === -1, 'must not leak outside bytes')
    eq((await call('/dsh-whale/voice-audio?pack=evil-pack&id=dotdot')).statusCode, 404, 'dotdot audio 404')
    eq((await call('/dsh-whale/voice-audio?pack=evil-pack&id=absolute')).statusCode, 404, 'absolute audio 404')
    const mm = await call('/dsh-whale/voice-pack-manifest.json?pack=evil-manifest')
    if (symlinksOk) eq(mm.statusCode, 404, 'manifest symlink escaping pack root must be rejected')
    else console.log('      (symlink unavailable: ' + symlinkErr + '; symlink-specific sub-check skipped)')
    const packs = jsonOf(await call('/dsh-whale/voice-packs.json'))
    const ep = packs.packs.find((p) => p.id === 'evil-pack')
    assert(!!ep && ep.available === true, 'evil pack still listed via its valid entries')
    eq(ep.utterances, mj.utterances.length, 'listed utterance count matches filtered manifest')
  } finally {
    fs.writeFileSync(registryPath, savedRegistry)
    fs.writeFileSync(configPath, savedConfig)
  }
})

// —— 注入顺序与安全模式 ——
const inject = injectionListeners[0]
let appended = []

await t('桌面端：推的是 structured inline script 行（无 script-src），语音行先于 widget 行', () => {
  const table = []
  inject(table)
  eq(table.length, 2, 'row count')
  for (const row of table) {
    eq(row.kind, 'script', 'row kind')
    eq(row.placement, 'body', 'placement')
    assert(typeof row.text === 'string' && row.text.length > 0, 'inline text')
    assert(row.text.indexOf('script-src') === -1, 'must not use script-src')
  }
  assert(table[0].text.indexOf('/dsh-whale/voice-runtime.js') >= 0, 'row0 should be voice runtime')
  assert(table[1].text.indexOf('/dsh-whale/widget.js') >= 0, 'row1 should be widget')
  assert(table[0].text.indexOf('/dsh-whale/widget.js') === -1, 'voice row must not load widget')
  assert(table[1].text.indexOf('/dsh-whale/voice-runtime.js') === -1, 'widget row must not load voice')
  // 再调一次不重复推
  inject(table)
  eq(table.length, 2, 'idempotent row count')
})

await t('桌面端：在假 document 里真跑行文本 → 先插 voice runtime、后插 widget，均 async=false 且吞 onerror', () => {
  const table = []
  inject(table)
  appended = []
  const doc = {
    body: { appendChild(el) { appended.push(el) } },
    createElement(tag) { return { tag, src: '', async: true, onerror: null, onload: null } },
  }
  for (const row of table) vm.runInNewContext(row.text, { document: doc })
  eq(appended.length, 2, 'appended count')
  eq(appended[0].src, '/dsh-whale/voice-runtime.js', 'first script')
  eq(appended[1].src, '/dsh-whale/widget.js', 'second script')
  for (const s of appended) {
    eq(s.async, false, 'async flag (动态 script 默认 true，必须显式 false 才保证插入顺序)')
    assert(typeof s.onerror === 'function', 'onerror swallowed')
    s.onerror() // 路由缺失/插件停用时静默，不抛
  }
})

await t('桌面端：旧表里已有 widget 行（或旧 script-src 行）时，仍补语音行且排在旧行之前', () => {
  const legacy = [{ kind: 'script', placement: 'body', text: '(function(){var s=document.createElement("script");s.src="/dsh-whale/widget.js";s.onerror=function(){};document.body.appendChild(s)})()' }]
  inject(legacy)
  eq(legacy.length, 2, 'legacy row count')
  assert(legacy[0].text.indexOf('/dsh-whale/voice-runtime.js') >= 0, 'voice row should be first')
  const legacySrc = [{ kind: 'script-src', src: '/dsh-whale/widget.js' }]
  inject(legacySrc)
  eq(legacySrc.length, 2, 'legacy script-src row count')
  eq(legacySrc[0].kind, 'script', 'added row must be inline script, not script-src')
  assert(legacySrc[0].text.indexOf('/dsh-whale/voice-runtime.js') >= 0, 'voice row should precede legacy script-src widget row')
})

await t('Web tapIndex：voice defer 标签在 widget 之前，重复调用不重复插', () => {
  eq(tapIndexers.length, 1, 'tapIndex count')
  const html = '<html><body><main>app</main></body></html>'
  const out = tapIndexers[0](html)
  const vi = out.indexOf('/dsh-whale/voice-runtime.js')
  const wi = out.indexOf('/dsh-whale/widget.js')
  assert(vi >= 0 && wi >= 0, 'both scripts injected')
  assert(vi < wi, 'voice runtime must come before widget in html')
  assert(out.indexOf('<script defer src="/dsh-whale/voice-runtime.js"></script>') >= 0, 'voice tag with defer')
  assert(out.indexOf('<script defer src="/dsh-whale/widget.js"></script>') >= 0, 'widget tag with defer')
  eq(tapIndexers[0](out), out, 'idempotent tapIndex')
  // 页面上已经有 widget 标签时，补的语音标签也必须排在它前面
  const out2 = tapIndexers[0]('<html><body><script src="/dsh-whale/widget.js"></script></body></html>')
  const v2 = out2.indexOf('/dsh-whale/voice-runtime.js')
  const w2 = out2.indexOf('/dsh-whale/widget.js')
  assert(v2 >= 0 && w2 >= 0 && v2 < w2, 'voice tag must precede an existing widget tag')
})

// —— 新版挂件替换点（上游 v0.4.3 结构 + 我们的语音接入）——
const widgetSrc = fs.readFileSync(path.join(ROOT, 'assets/whale-widget.js'), 'utf8')
function extractFunction(src, signature) {
  const start = src.indexOf(signature)
  if (start < 0) throw new Error('function not found: ' + signature)
  const open = src.indexOf('{', start)
  let depth = 0
  let q = null
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (q) { if (c === '\\') i++; else if (c === q) q = null; continue }
    if (c === "'" || c === '"' || c === '`') { q = c; continue }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i++; continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (!depth) return src.slice(start, i + 1) }
  }
  throw new Error('unbalanced function: ' + signature)
}

await t('挂件：上游 v0.4.3 新功能仍在，语音接入点在 bubbleRenderModules 真实渲染之后', () => {
  assert(widgetSrc.indexOf('function playTaskEndSound(opts)') >= 0, 'upstream playTaskEndSound(opts) missing')
  assert(widgetSrc.indexOf('function soundClaimOnce(key, ttlMs)') >= 0, 'upstream soundClaimOnce missing')
  assert(widgetSrc.indexOf('function soundVolumeOf(kind, override)') >= 0, 'upstream soundVolumeOf missing')
  assert(widgetSrc.indexOf('function playBindingSound(bind, ev, opts)') >= 0, 'upstream playBindingSound missing')
  assert(widgetSrc.indexOf('function frameIconSvg(') >= 0 && widgetSrc.indexOf('var bubbleFrames = null') >= 0, 'upstream custom bubble frame code missing')
  assert(widgetSrc.indexOf('token 来!') >= 0 && widgetSrc.indexOf('内存泄露') >= 0, 'upstream new quotes missing')
  assert(fs.existsSync(path.join(ROOT, 'assets/approve-default.wav')), 'upstream audio asset missing')
  assert(fs.existsSync(path.join(ROOT, 'icon.png')), 'icon.png missing')
  const m = /bubbleRowsTo\(textBox, mods\)\s*\n\s*dshwVoicePlayPicked\(mods\)/.exec(widgetSrc)
  assert(!!m, 'dshwVoicePlayPicked(mods) must follow bubbleRowsTo(textBox, mods) in bubbleRenderModules')
  const count = (widgetSrc.match(/dshwVoicePlayPicked\(/g) || []).length
  eq(count, 2, 'call+definition count (only bubbleRenderModules should call it)')
})

await t('挂件：dshwVoicePlayPicked 只报告当前显示的那句（_lastPick）与音量，静音/无运行时都不炸', () => {
  const fnSrc = extractFunction(widgetSrc, 'function dshwVoicePlayPicked(mods)')
  const calls = []
  const sb = {
    soundOn: true, soundVol: 0.75,
    window: { __dshWhaleVoice: { play: (o) => { calls.push(o); return true } } },
  }
  const c = vm.createContext(sb)
  vm.runInContext(fnSrc + '\nthis.__call = dshwVoicePlayPicked', c)
  const mods = [
    { type: 'text', text: 'x' },
    { type: 'random', lines: [{ t: '第一句' }, { t: '第二句（屏幕上）' }], _lastPick: 1 },
    { type: 'random', lines: [{ t: '第三句' }], _lastPick: 0 },
  ]
  sb.__call(mods)
  eq(calls.length, 1, 'only first rendered random module spoken')
  eq(calls[0].text, '第二句（屏幕上）', 'must use _lastPick')
  eq(calls[0].volume, 0.75, 'volume')
  sb.soundVol = 0
  sb.__call(mods)
  eq(calls.length, 2, 'second call with volume 0')
  eq(calls[1].volume, 0, 'volume 0 is valid and must not fall back to 0.9')
  sb.soundOn = false
  sb.__call(mods)
  eq(calls.length, 2, 'soundOn=false must stay silent')
  sb.soundOn = true
  sb.window = {}
  sb.__call(mods) // no runtime -> no throw
})

await t('挂件：新版 playTaskEndSound —— 确认真正会播任务结束音才打断语音，绑定音/试听/空选择/去重拒绝不误打断', () => {
  assert(widgetSrc.indexOf('var TASK_END_VOICE_HOLD_MS = 1200') >= 0, 'TASK_END_VOICE_HOLD_MS missing')
  const fnSrc = extractFunction(widgetSrc, 'function playTaskEndSound(opts)')
  const interrupts = []
  const playedUrls = []
  const groupCalls = []
  let claimOk = true
  const sb = {
    usageSet: { taskEnd: { on: true, sel: 'frag:turnend' } },
    taskEndSel: { value: '' },
    soundOn: true,
    TASK_END_VOICE_HOLD_MS: 1200,
    window: { __dshWhaleVoice: { interrupt: (ms) => { interrupts.push(ms) } } },
    playTaskEndGroupClick(groupId, vol, yieldVoice) { groupCalls.push({ groupId, yieldVoice }) },
    soundSlotUrls() { return { url: '', alt: '' } },
    soundClaimOnce() { return claimOk },
    soundVolumeOf() { return 0.5 },
    dshwvSound(url) { playedUrls.push(url); return { play() { return Promise.resolve() }, volume: 1 } },
    encodeURIComponent,
  }
  const c = vm.createContext(sb)
  vm.runInContext(fnSrc + '\nthis.__playEnd = playTaskEndSound', c)

  // 路径 A：每轮任务结束音（无 o.sel）→ 先让位
  sb.__playEnd()
  eq(interrupts.length, 1, 'task-end should interrupt voice')
  eq(interrupts[0], 1200, 'hold ms')
  eq(playedUrls.length, 1, 'task-end sound played')
  eq(playedUrls[0], '/dsh-whale/audio-fragment?id=turnend', 'upstream fragment route unchanged')

  // 绑定音（带 sel：提问/授权等）→ 不打断语音
  sb.__playEnd({ sel: 'frag:question' })
  eq(interrupts.length, 1, 'binding sound must not interrupt voice')
  eq(playedUrls.length, 2, 'binding sound played')

  // 试听 → 不打断语音
  sb.__playEnd({ sel: 'frag:question', preview: true })
  eq(interrupts.length, 1, 'preview must not interrupt voice')

  // 任务结束音关闭 → 不打断
  sb.usageSet.taskEnd.on = false
  sb.__playEnd()
  eq(interrupts.length, 1, 'disabled task-end must not interrupt voice')

  // 任务结束音开着，但选中项为空 → 没有声音也不该静音语音
  sb.usageSet.taskEnd.on = true
  sb.usageSet.taskEnd.sel = ''
  sb.taskEndSel.value = ''
  sb.__playEnd()
  eq(interrupts.length, 1, 'empty task-end selection must not interrupt voice')
  eq(playedUrls.length, 3, 'empty task-end selection plays nothing')

  // 跨实例去重拒绝 → 这一次没播任务音，也不打断本实例语音
  sb.usageSet.taskEnd.sel = 'frag:turnend'
  claimOk = false
  sb.__playEnd()
  eq(interrupts.length, 1, 'dedupe-rejected task-end must not interrupt voice')
  eq(playedUrls.length, 3, 'dedupe-rejected task-end plays nothing')

  // 真正会播 → 打断一次并播放
  claimOk = true
  sb.__playEnd()
  eq(interrupts.length, 2, 'confirmed task-end should interrupt voice')
  eq(playedUrls.length, 4, 'confirmed task-end sound plays')

  // 音效组：把“是否属于每轮任务结束音”传给组播放函数（组内自己判断空槽后再让位）
  sb.usageSet.taskEnd.sel = 'grp:g1'
  sb.__playEnd()
  sb.__playEnd({ sel: 'grp:g1' })
  eq(groupCalls.length, 2, 'group calls recorded')
  eq(groupCalls[0].groupId, 'g1', 'group id (task-end)')
  eq(groupCalls[0].yieldVoice, true, 'task-end group should yield voice once it really plays')
  eq(groupCalls[1].yieldVoice, false, 'binding group must not yield voice')
  eq(interrupts.length, 2, 'playTaskEndSound itself must not double-interrupt for groups')
})

await t('挂件：playTaskEndGroupClick —— 仅真实会播的任务结束音效组才打断语音（空槽空组不误打断）', () => {
  const fnSrc = extractFunction(widgetSrc, 'function playTaskEndGroupClick(groupId, volOverride, yieldVoice)')
  const interrupts = []
  const played = []
  const sb = {
    TASK_END_VOICE_HOLD_MS: 1200,
    window: { __dshWhaleVoice: { interrupt: (ms) => { interrupts.push(ms) } } },
    audioGroups: [
      { id: 'g1', press: 'frag:a', release: '' },
      { id: 'g2', press: '', release: '' },
      { id: 'g3', press: '', release: 'frag:r' },
    ],
    soundSlotUrls(kind, groupId) {
      const g = sb.audioGroups.find((x) => x.id === groupId) || {}
      const slot = kind === 'press' ? g.press : g.release
      return { url: slot ? ('/u/' + groupId + '/' + kind) : '', alt: '' }
    },
    soundVolumeOf() { return 0.5 },
    dshwvWarm() {},
    dshwvSound(url) { played.push(url); return { play() { return Promise.resolve() }, pause() {}, currentTime: 0, volume: 1, onended: null } },
  }
  const c = vm.createContext(sb)
  vm.runInContext(fnSrc + '\nthis.__group = playTaskEndGroupClick', c)
  sb.__group('g1', undefined, true)
  eq(interrupts.length, 1, 'task-end group with press sound should interrupt')
  eq(interrupts[0], 1200, 'hold ms')
  eq(played.length, 1, 'press played')
  eq(played[0], '/u/g1/press', 'press url')
  sb.__group('g2', undefined, true)
  eq(interrupts.length, 1, 'empty group must not interrupt voice')
  eq(played.length, 1, 'empty group plays nothing')
  sb.__group('g1', undefined, false)
  eq(interrupts.length, 1, 'binding group (yieldVoice=false) must not interrupt')
  eq(played.length, 2, 'binding group still plays')
  sb.__group('g3', undefined, true)
  eq(interrupts.length, 2, 'release-only task-end group should interrupt when it actually plays')
  eq(played[played.length - 1], '/u/g3/release', 'release-only url')
})

// —— 收尾 ——
for (const d of cleanups) { try { d() } catch (err) {} }
try { fs.rmSync(TMP, { recursive: true, force: true }) } catch (err) {}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
