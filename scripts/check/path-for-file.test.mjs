/**
 * `pathForFile` 的取路径策略断言。
 *
 * 审核要求：拖入路径**只能**来自 `webUtils.getPathForFile(file)`，页面上挂的 `file.path`
 * 一律不作数，也不许拿磁盘元信息（名字 / size / mtime）给它做兜底。
 *
 * 历史故障（doc/review-list.md 第 1 条）：旧实现留了 `file.path` 兜底分支 + `fileMatchesDisk` 校验，
 * 页面可以
 *   1. `new File([], 'Documents')` 拿到一个**真** File；
 *   2. 把 `path` 指到 `/Users/xxx/Documents`；
 *   3. 把 `lastModified` 定义成 `undefined` → `Number(undefined)` 是 `NaN` → mtime 校验整段跳过；
 *   4. 目录分支又不比对 size → 只比 basename 就 `return true`；
 * 于是 `grantPaths` 把整个目录登记成可读可写，页面零手势拿到目录枚举 + 写入权限。
 *
 * 本脚本分两段跑（都要绿）：
 * - `web`（默认）：有 webUtils。只认它给出的路径；带上 `path` / 伪元信息的 File 一律空串且不授权。
 * - `no-web`（子进程）：模拟宿主根本没有 webUtils。此时**也不退回** `file.path`，
 *   哪怕元信息与磁盘完全一致 —— 拖入失效是已知代价，不能换成白名单可被页面写。
 *
 * 直接 node scripts/check/path-for-file.test.mjs 运行，不依赖测试框架。
 */
import Module, { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const selfPath = fileURLToPath(import.meta.url)

/** 子进程模式：没有 webUtils（等价 uTools 7.x / Electron 22） */
const NO_WEBUTILS = process.argv.includes('--no-web-utils')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pathfile-test-'))
process.env.HOME = root
process.env.USERPROFILE = root
// 关掉 binaries 启动预热，本用例不关心 ffmpeg
process.env.AUDIO_BATCH_NO_WARMUP = '1'

/**
 * electron 打桩。
 * - web 模式：`getPathForFile` 读 File 上的 `__testPath`，等价于 Electron 内部那张 File↔磁盘映射表。
 * - no-web 模式：返回 `{}`，等价于 Electron 22（连 webUtils 都没有）。
 * 只拦 'electron' 这一个 specifier。
 */
const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') {
    if (NO_WEBUTILS) return {}
    return { webUtils: { getPathForFile: (file) => (file && file.__testPath) || '' } }
  }
  return origLoad.call(this, request, ...rest)
}

const work = path.join(root, 'work')
const outside = path.join(root, 'outside')
const tempDir = path.join(root, 'tmp')
for (const d of [work, outside, tempDir]) fs.mkdirSync(d, { recursive: true })

global.window = {
  utools: {
    dbStorage: { getItem: () => null, setItem: () => {} },
    getPath: (name) => (name === 'desktop' ? path.join(root, 'desk') : tempDir),
    getPluginTempPath: () => tempDir,
    getAppVersion: () => (NO_WEBUTILS ? '7.8.0' : '8.0.2')
  }
}

const api = require('../../preload/index.js') && global.window.audioServices
const guard = require('../../preload/lib/guard.js')

let pass = 0
const fails = []
const ok = (name, cond, detail = '') => (cond ? (pass += 1) : fails.push(`${name}${detail ? ' → ' + detail : ''}`))

ok('preload 加载', Boolean(api && api.pathForFile), 'audioServices 为空')

if (!NO_WEBUTILS) {
  /* ---------------- 1. 有 webUtils：只有它能给路径 ---------------- */

  ok('新版宿主不报旧版', api.getHostInfo().utools === '8.0.2' && api.getHostInfo().legacy === false, JSON.stringify(api.getHostInfo()))

  const real = path.join(work, 'song.mp3')
  fs.writeFileSync(real, 'abcdef')

  const dragged = new File(['abcdef'], 'song.mp3')
  dragged.__testPath = real
  ok('真实拖入能还原路径', api.pathForFile(dragged) === real, String(api.pathForFile(dragged)))
  ok('真实拖入获得读授权', guard.assertReadFile(real).ok === true)
  ok('真实拖入的父目录获得写授权', guard.assertWriteDir(work).ok === true)

  /* ---------------- 2. 审核报告里的那组绕过：一律拒绝 ---------------- */

  // ① 真 File + path 指到目录 + lastModified 抹成 undefined（旧实现整段跳过 mtime 校验）
  const victimDir = path.join(outside, 'Documents')
  fs.mkdirSync(victimDir, { recursive: true })
  const forgedDir = new File([], 'Documents')
  forgedDir.path = victimDir
  Object.defineProperty(forgedDir, 'lastModified', { value: undefined })
  ok('真 File + 目录 path + undefined mtime 被拒', api.pathForFile(forgedDir) === '')
  ok('该目录没有被登记为可读', guard.assertReadDir(victimDir).ok === false)
  ok('该目录没有被登记为可写', guard.assertWriteDir(victimDir).ok === false)

  // ② 真 File + path 指到真实文件 + 元信息与磁盘完全一致（名字 / size / mtime 都对得上）
  //    这是旧 `fileMatchesDisk` 会放行的输入：现在也必须拒绝，因为 path 来自页面而非宿主。
  const secret = path.join(outside, 'id_rsa')
  fs.writeFileSync(secret, 'abcdef')
  const secretStat = fs.statSync(secret)
  const forgedFile = new File(['abcdef'], 'id_rsa', { lastModified: secretStat.mtimeMs })
  forgedFile.path = secret
  ok('元信息全对的伪造 path 仍被拒', api.pathForFile(forgedFile) === '')
  ok('伪造路径未获得读授权', guard.assertReadFile(secret).ok === false)
  ok('伪造路径的父目录未获得写授权', guard.assertWriteDir(outside).ok === false)

  // ③ 目录（真拖入目录会由宿主给出路径，这里模拟「webUtils 没给路径、只有 path」）
  const albumDir = path.join(work, 'album')
  fs.mkdirSync(albumDir)
  const droppedDir = new File([], 'album')
  droppedDir.path = albumDir
  ok('只有 path 的目录被拒', api.pathForFile(droppedDir) === '')
  ok('该目录没有被登记为可读（2）', guard.assertReadDir(albumDir).ok === false)

  // ④ 非 File 一律不认
  ok('{path} 普通对象被拒', api.pathForFile({ path: secret }) === '' && api.pathForFile({ path: victimDir }) === '')
  ok('字符串 / null / undefined 被拒', api.pathForFile(secret) === '' && api.pathForFile(null) === '' && api.pathForFile() === '')
  ok('内存里 new 的 File 取不到路径', api.pathForFile(new File(['x'], 'memory.wav')) === '')
} else {
  /* ---------------- 3. 没有 webUtils：不退回 file.path ---------------- */

  ok('uTools 7.x 被识别为旧宿主', api.getHostInfo().utools === '7.8.0' && api.getHostInfo().legacy === true, JSON.stringify(api.getHostInfo()))

  const real = path.join(work, 'song.mp3')
  fs.writeFileSync(real, 'abcdef')
  const st = fs.statSync(real)

  const withPath = new File(['abcdef'], 'song.mp3', { lastModified: st.mtimeMs })
  withPath.path = real
  ok('没有 webUtils 也不认 file.path（元信息一致）', api.pathForFile(withPath) === '')
  ok('没有 webUtils 时未登记读授权', guard.assertReadFile(real).ok === false)
  ok('没有 webUtils 时未登记父目录写授权', guard.assertWriteDir(work).ok === false)
}

if (!NO_WEBUTILS) {
  // 反向锁：删掉兼容分支后，没有 webUtils 的宿主也不能把 file.path 放回来
  const child = spawnSync(process.execPath, [selfPath, '--no-web-utils'], {
    env: { ...process.env, HOME: root, USERPROFILE: root },
    encoding: 'utf8'
  })
  ok('no-web 子场景通过', child.status === 0, `${child.stdout || ''}${child.stderr || ''}`.trim().slice(0, 500))
}

fs.rmSync(root, { recursive: true, force: true })

console.log(`\n通过 ${pass} 项${NO_WEBUTILS ? '（no-web 模式）' : ''}`)
if (fails.length) {
  console.log(`失败 ${fails.length} 项：`)
  for (const f of fails) console.log('  ✗', f)
  process.exit(1)
}
console.log('✓ pathForFile 只认 webUtils.getPathForFile，无 file.path 兜底')
