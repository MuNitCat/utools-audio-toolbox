/**
 * 端到端冒烟：用真实 preload + 真实 ffmpeg 跑一条转换，
 * 顺带验证「参数白名单拒绝注入」「本次产出可删」「采集接口可用」。
 * 没有 ffmpeg 时直接 skip（exit 0）。
 */
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)

let hasFFmpeg = true
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
} catch (_) {
  hasFFmpeg = false
}
if (!hasFFmpeg) {
  console.log('跳过：本机没有 ffmpeg')
  process.exit(0)
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-'))
process.env.HOME = root
process.env.USERPROFILE = root

const outDir = path.join(root, 'out')
const tempDir = path.join(root, 'tmp')
fs.mkdirSync(outDir, { recursive: true })
fs.mkdirSync(tempDir, { recursive: true })

const src = path.join(root, 'src.wav')
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', src])

global.window = {
  utools: {
    dbStorage: { getItem: () => null, setItem: () => {} },
    getPath: (name) => (name === 'downloads' || name === 'desktop' ? outDir : root),
    getPluginTempPath: () => tempDir,
    // 授权源文件只能走用户手势：这里假装用户在选择框里点了 src
    showOpenDialog: () => [src]
  }
}

const api = require('../../preload/index.js') && global.window.audioServices
const A = await import('../../src/core/args.js')

let pass = 0
const fails = []
const ok = (name, cond, detail = '') => (cond ? (pass += 1) : fails.push(`${name}${detail ? ' → ' + String(detail).slice(0, 2500) : ''}`))

ok('preload 加载', Boolean(api && api.version), 'audioServices 为空')
ok('caps.guard', api.caps && api.caps.guard === 1)

// 授权源文件：模拟「用户在选择框里选中」（pathForFile 只认真实 File + Electron 的
// webUtils，纯 Node 进程两者都不具备，所以走同属用户手势的 chooseFiles）
api.chooseFiles()
// 等异步探测就绪（真实使用中首次任务可能仍走宿主内置，行为一致）
await api.getBinariesAsync()

// 1. 正常转换
const out = path.join(outDir, 'ok.m4a')
const convertArgs = A.convert({ input: src, output: out, format: 'm4a', bitrate: 128 })
try {
  await api.run('smoke-1', convertArgs, {})
  ok('转换产出文件', fs.existsSync(out))
  const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', out], { encoding: 'utf8' })
  ok('产物编码为 aac', /aac/.test(probe), probe.trim())
} catch (err) {
  ok('转换产出文件', false, err.message)
}

// 遍历其余容器，确认真实的封装能通过输出检查。本机缺少可选编码器时跳过对应格式。
const encoders = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
for (const format of ['aac', 'mp3', 'alac', 'opus', 'ogg']) {
  const { encoder, ext } = A.CONTAINERS[format]
  if (!encoders.includes(' ' + encoder + ' ')) {
    const opus = path.join(outDir, 'check-opus.opus')
    if (format === 'ogg' && fs.existsSync(opus)) {
      const output = path.join(outDir, 'check-copy.ogg')
      await api.run('ogg-copy', A.convert({ input: opus, output, format, copy: true }))
      ok('Ogg 封装检查', fs.statSync(output).size > 0)
    }
    console.log('跳过本机缺少的编码器', encoder)
    continue
  }
  const output = path.join(outDir, 'check-' + format + '.' + ext)
  try {
    await api.run('check-' + format, A.convert({ input: src, output, format, bitrate: 128 }))
    ok(format + ' 产出有效', fs.statSync(output).size > 0)
  } catch (err) {
    ok(format + ' 转换或校验失败', false, err.tail || err.message)
  }
}

// 2. 本次产出可以删
const rm = api.removeFile(out)
ok('产出可删除', rm && rm.ok === true, JSON.stringify(rm))

// 3. 未授权路径不能动
const rmForeign = api.removeFile(src)
ok('源文件不可删', rmForeign && rmForeign.ok === false, JSON.stringify(rmForeign))

// 4. 参数注入被拒（未授权输入）
let rejected = false
try {
  await api.run('smoke-2', ['-hide_banner', '-nostdin', '-y', '-i', '/etc/passwd', '-c:a', 'aac', path.join(outDir, 'x.m4a')])
} catch (err) {
  rejected = err && err.code === 'EARGS_INVALID'
}
ok('未授权输入被拒', rejected)

// 5. 未知 flag 被拒
let rejectedFlag = false
try {
  await api.run('smoke-3', ['-hide_banner', '-i', src, '-f', 'lavfi', '-i', 'testsrc', path.join(outDir, 'y.m4a')])
} catch (err) {
  rejectedFlag = err && err.code === 'EARGS_INVALID'
}
ok('高危 flag 被拒', rejectedFlag)

// 6. 采集接口（silencedetect 形态）
try {
  const cap = await api.runCapture('smoke-4', A.silenceDetect({ input: src, noise: -35, minSilence: 0.5 }))
  ok('采集接口可用', cap && typeof cap.text === 'string')
} catch (err) {
  ok('采集接口可用', false, err.message)
}

// 7. 即时预览（输出固定临时目录）
try {
  const res = await api.renderPreview({ input: src, kind: 'spectrum', width: 640, height: 320, seconds: 2, token: 'smoke' })
  ok('预览返回 dataUrl', Boolean(res && res.dataUrl && res.dataUrl.startsWith('data:image/')))
} catch (err) {
  ok('预览返回 dataUrl', false, err.message)
}

// 8. 输出到未授权目录被拒
let outRejected = false
try {
  await api.run('smoke-5', A.convert({ input: src, output: '/etc/evil.m4a', format: 'm4a', bitrate: 128 }))
} catch (err) {
  outRejected = err && err.code === 'EARGS_INVALID'
}
ok('越权输出被拒', outRejected)

// 试听、拖选后的毫秒裁剪、封面保留和自定义处理流程。
try {
  const { loadAudition } = await import('../../src/core/audition.js')
  const clip = await loadAudition(src, 1, 'test')
  ok('试听从第 1 秒开始，返回两秒波形', Math.abs(clip.duration - 2) < 0.01 && clip.path.length > 480)
  ok('试听结束后清掉临时 WAV', !fs.readdirSync(tempDir).some((file) => file.endsWith('.wav')))
  const part = path.join(outDir, 'part.wav')
  await api.run('clip', A.clip({ input: src, output: part, format: 'wav', start: 0.232, end: 1.414 }))
  const clipped = await api.probe(part)
  ok('裁剪范围正确', Math.abs(clipped.duration - 1.182) < 0.01, clipped.duration)
  const edited = path.join(outDir, 'edited.flac')
  await api.run('edit', A.edit({
    input: src, output: edited, format: 'flac', speed: 1.5, duration: 3, gainDb: 2, fadeOut: 0.2,
    steps: ['denoise', 'speed', 'gain', 'fade', 'normalize'], tags: { artist: '测试' }
  }))
  const info = await api.probe(edited)
  ok('组合处理变速及响度采样率', Math.abs(info.duration - 2) < 0.1 && info.sampleRate === 48000, JSON.stringify(info))
  const picture = path.join(outDir, 'wave.png')
  await api.run('wave', A.visualize({ input: src, output: picture, kind: 'waveform', width: 400, height: 200 }))
  const withCover = path.join(outDir, 'cover.flac')
  await api.run('cover', A.writeMetadata({ input: edited, output: withCover, format: 'flac', coverPath: picture, tags: { title: '原题' } }))
  const tagged = path.join(outDir, 'tagged.flac')
  await api.run('tags', A.writeMetadata({ input: withCover, output: tagged, format: 'flac', keepCover: true, tags: { artist: '新作者' } }))
  const meta = await api.probe(tagged)
  ok('写艺术家时保留封面和标题', meta.hasCover && Object.values(meta.tags).includes('原题') && Object.values(meta.tags).includes('新作者'), JSON.stringify(meta))
  const jpg = path.join(outDir, 'converted.jpg')
  await api.run('jpg', A.extractCover({ input: tagged, output: jpg }))
  ok('PNG 封面导出为真实 JPEG', fs.readFileSync(jpg).readUInt16BE() === 0xffd8)
} catch (err) {
  ok('试听、裁剪、流程与标签封面', false, err.tail || err.message)
}

fs.rmSync(root, { recursive: true, force: true })

console.log(`\n通过 ${pass} 项`)
if (fails.length) {
  console.log(`失败 ${fails.length} 项：`)
  for (const f of fails) console.log('  ✗', f)
  process.exit(1)
}
console.log('✓ 端到端冒烟通过')
