/**
 * `pathForFile` 的取路径策略断言。
 *
 * 背景：审核要求「只认真实 File + webUtils.getPathForFile」，但那是 Electron ≥ 32 的能力。
 * uTools 7.x 跑在 Electron 22 上，**根本没有 webUtils**，`File.path` 是唯一来源
 * （uTools 自己的插件商店界面也是读 `dataTransfer.files[n].path`）。
 * 所以 preload 走两条通道：有 webUtils 就用它；没有才退回 `file.path`，
 * 且必须「文件名 + 字节数 + mtime」与磁盘一致 —— 页面能 new File 并挂 path，但读不到磁盘。
 *
 * 本脚本模拟「宿主没有 webUtils」（Electron 22），锁住兼容分支：
 * 1. 真实拖入的 File 能还原路径并授权
 * 2. 页面 `new File` + 伪造 path（名字 / 大小 / mtime 任一不符）、以及 `{path}` 普通对象，一律拒绝且不授权
 *
 * 直接 node scripts/check/path-for-file.test.mjs 运行，不依赖测试框架。
 */
import Module, { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const require = createRequire(import.meta.url)

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pathfile-test-'))
process.env.HOME = root
process.env.USERPROFILE = root
// 关掉 binaries 启动预热，本用例不关心 ffmpeg
process.env.AUDIO_BATCH_NO_WARMUP = '1'

/**
 * 把 electron 模块换成空对象：等价于 Electron 22（没有 webUtils），
 * 这样 preload 会走 File.path 兼容分支。
 */
const origLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') return {}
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
    getPluginTempPath: () => tempDir
  }
}

const api = require('../../preload/index.js') && global.window.audioServices
const guard = require('../../preload/lib/guard.js')

let pass = 0
const fails = []
const ok = (name, cond, detail = '') => (cond ? (pass += 1) : fails.push(`${name}${detail ? ' → ' + detail : ''}`))

ok('preload 加载', Boolean(api && api.pathForFile), 'audioServices 为空')

/* ---------------- 1. 真实拖入：File 元信息与磁盘一致 ---------------- */

const real = path.join(work, 'song.mp3')
fs.writeFileSync(real, 'abcdef')
const realStat = fs.statSync(real)

/** 造一个「像宿主给的真 File」：名字/大小/mtime 都与磁盘一致，再挂上 path */
const dragged = new File(['abcdef'], 'song.mp3', { lastModified: realStat.mtimeMs })
dragged.path = real

ok('真实拖入能还原路径', api.pathForFile(dragged) === real, String(api.pathForFile(dragged)))
ok('真实拖入获得读授权', guard.assertReadFile(real).ok === true)
ok('真实拖入的父目录获得写授权', guard.assertWriteDir(work).ok === true)

/* ---------------- 2. 伪造路径一律拒绝 ---------------- */

const secret = path.join(outside, 'id_rsa')
fs.writeFileSync(secret, 'abcdef')
// 把 mtime 挪到 1 小时前：页面猜不中这个时间点
const old = new Date(Date.now() - 3600 * 1000)
fs.utimesSync(secret, old, old)
const secretStat = fs.statSync(secret)

ok('{path} 普通对象被拒', api.pathForFile({ path: secret }) === '')
ok('字符串被拒', api.pathForFile(secret) === '')

// 名字对、大小对、mtime 猜不中
const fakeMtime = new File(['abcdef'], 'id_rsa', { lastModified: Date.now() })
fakeMtime.path = secret
ok('mtime 不符被拒', api.pathForFile(fakeMtime) === '')

// 名字对、mtime 对、大小不对
const fakeSize = new File(['abc'], 'id_rsa', { lastModified: secretStat.mtimeMs })
fakeSize.path = secret
ok('大小不符被拒', api.pathForFile(fakeSize) === '')

// 大小对、mtime 对、名字不对
const fakeName = new File(['abcdef'], 'song.mp3', { lastModified: secretStat.mtimeMs })
fakeName.path = secret
ok('名字不符被拒', api.pathForFile(fakeName) === '')

ok('伪造路径始终没有被授权', guard.assertReadFile(secret).ok === false)
ok('伪造路径的父目录没有被授权写入', guard.assertWriteDir(outside).ok === false)

/* ---------------- 3. 目录：名字 + mtime 对得上才放行 ---------------- */

const albumDir = path.join(work, 'album')
fs.mkdirSync(albumDir)
const dirStat = fs.statSync(albumDir)
const droppedDir = new File([], 'album', { lastModified: dirStat.mtimeMs })
droppedDir.path = albumDir
ok('真实拖入的目录能授权', api.pathForFile(droppedDir) === albumDir && guard.assertReadDir(albumDir).ok === true)

const fakeDir = new File([], 'album', { lastModified: Date.now() - 7200 * 1000 })
fakeDir.path = path.join(root, 'nowhere')
ok('对不上磁盘的目录被拒', api.pathForFile(fakeDir) === '')

fs.rmSync(root, { recursive: true, force: true })

console.log(`\n通过 ${pass} 项`)
if (fails.length) {
  console.log(`失败 ${fails.length} 项：`)
  for (const f of fails) console.log('  ✗', f)
  process.exit(1)
}
console.log('✓ pathForFile 取路径策略符合预期')
