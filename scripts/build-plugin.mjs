import { readFile, writeFile, cp, readdir, stat, mkdir } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { TOOL_NAMES } from '../src/core/tool-names.js'
import { TOOL_DEFS } from '../src/core/tool-schemas.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const dist = path.join(root, 'dist')

function fail(message) {
  console.error(`\n✗ 构建校验失败：${message}\n`)
  process.exit(1)
}

/**
 * `/` 在这个位置是正则的开头，而不是除法。
 * 只看已输出代码的末尾：注释不参与判断，字符串里的内容已经原样留下。
 * @param {string} emitted 当前代码区已经输出的文本
 * @returns {boolean} 可以开始一条正则时返回 true
 */
function mayBeRegex(emitted) {
  const tail = emitted.slice(-80).replace(/\s+$/, '')
  if (!tail) return true
  const last = tail[tail.length - 1]
  if ('([{,;:?=|&!~^*%<>+-'.includes(last)) return true
  return /(?:^|[^A-Za-z0-9_$])(return|throw|case|else|do|typeof|void|delete|in|of|instanceof|yield|await)$/.test(tail)
}

/**
 * @param {string} code 源码
 * @param {number} i 引号所在下标
 * @param {string} quote 引号字符
 * @returns {number} 字符串结束后的下标
 */
function readString(code, i, quote) {
  i += 1
  while (i < code.length) {
    const ch = code[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    i += 1
    if (ch === quote || ch === '\n') break
  }
  return i
}

/**
 * @param {string} code 源码
 * @param {number} i 正则开头 `/` 的下标
 * @returns {number} 正则（含 flags）结束后的下标
 */
function readRegex(code, i) {
  i += 1
  let inClass = false
  while (i < code.length) {
    const ch = code[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '\n') return i
    if (ch === '[') inClass = true
    else if (ch === ']' && inClass) inClass = false
    else if (ch === '/' && !inClass) {
      i += 1
      while (i < code.length && /[a-z]/i.test(code[i])) i += 1
      return i
    }
    i += 1
  }
  return i
}

/**
 * 去掉 JS 注释。字符串、模板字符串、正则里的 `//` 和 `/*` 原样保留。
 * 不压缩空白、不改名：preload 必须保持明文多行，审核不接受单行打包。
 * @param {string} code 源代码
 * @returns {string} 去掉注释后的代码
 */
function stripJsComments(code) {
  const n = code.length
  let i = 0
  let out = ''
  const modes = ['code']
  const tails = ['']
  const depths = [0]

  const append = (text) => {
    out += text
    if (modes[modes.length - 1] === 'code') tails[tails.length - 1] += text
  }

  while (i < n) {
    const mode = modes[modes.length - 1]
    const c = code[i]
    const d = code[i + 1]

    if (mode === 'tmpl') {
      if (c === '\\') {
        append(c + (d || ''))
        i += 2
        continue
      }
      if (c === '`') {
        append('`')
        i += 1
        modes.pop()
        tails.pop()
        depths.pop()
        continue
      }
      if (c === '$' && d === '{') {
        append('${')
        i += 2
        modes.push('code')
        tails.push('')
        depths.push(1)
        continue
      }
      append(c)
      i += 1
      continue
    }

    if (c === '/' && d === '/') {
      i += 2
      while (i < n && code[i] !== '\n') i += 1
      continue
    }
    if (c === '/' && d === '*') {
      i += 2
      let sawNl = false
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] === '\n') sawNl = true
        i += 1
      }
      i = Math.min(n, i + 2)
      if (sawNl) append('\n')
      continue
    }
    if (c === '/' && mayBeRegex(tails[tails.length - 1])) {
      const end = readRegex(code, i)
      append(code.slice(i, end))
      i = end
      continue
    }
    if (c === "'" || c === '"') {
      const end = readString(code, i, c)
      append(code.slice(i, end))
      i = end
      continue
    }
    if (c === '`') {
      append('`')
      i += 1
      modes.push('tmpl')
      tails.push('')
      depths.push(0)
      continue
    }

    append(c)
    if (c === '{') depths[depths.length - 1] += 1
    else if (c === '}') {
      depths[depths.length - 1] -= 1
      if (depths[depths.length - 1] === 0 && modes.length > 1 && modes[modes.length - 2] === 'tmpl') {
        modes.pop()
        tails.pop()
        depths.pop()
      }
    }
    i += 1
  }
  // 成块删掉的 JSDoc 会留下一串空行；收成最多一个空行，语句之间的换行还在
  return out.replace(/\n{3,}/g, '\n\n')
}

/**
 * 去掉 HTML 注释，以及不带 src 的 script 里的 JS 注释。
 * @param {string} html 页面源码
 * @returns {string} 去掉注释后的页面
 */
function stripHtmlComments(html) {
  const noHtml = html.replace(/<!--[\s\S]*?-->/g, '')
  return noHtml.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (full, attrs, body) => {
    if (/\ssrc\s*=/i.test(attrs)) return full
    return `<script${attrs}>${stripJsComments(body)}</script>`
  })
}

/**
 * 构建期自测：字符串和正则里的斜杠不能被当成注释删掉。
 * @returns {void} 无返回值
 */
function assertStripFixtures() {
  const concat = "lines.push(`file '${\"x\".replace(/'/g, \"'\\\\''\")}'`)\n"
  const cases = [
    ['const a = 1 // hi\nconst b = 2\n', 'const a = 1 \nconst b = 2\n'],
    ['const a = 1 /* x */ + 2\n', 'const a = 1  + 2\n'],
    ['const u = "https://ffmpeg.org/a"\n', 'const u = "https://ffmpeg.org/a"\n'],
    ["const u = 'http://x'\n", "const u = 'http://x'\n"],
    ['const r = /\\/\\//\n', 'const r = /\\/\\//\n'],
    ['const r = /[/\\\\:*?"<>|]/g\n', 'const r = /[/\\\\:*?"<>|]/g\n'],
    ['const x = a / b\n', 'const x = a / b\n'],
    ['return /a/g\n', 'return /a/g\n'],
    ['const s = `http://e.com ${1}`\n', 'const s = `http://e.com ${1}`\n'],
    ['const s = `a ${/* c */ 1}`\n', 'const s = `a ${ 1}`\n'],
    ['const n = margin / 2\n', 'const n = margin / 2\n'],
    [concat, concat]
  ]
  for (const [input, expected] of cases) {
    const got = stripJsComments(input)
    if (got !== expected) fail(`去注释夹具不符：\n期望 ${JSON.stringify(expected)}\n得到 ${JSON.stringify(got)}`)
  }
}

/**
 * 把目录里的 .js 注释去掉，并做语法检查。源码目录不动。
 * @param {string} dir 绝对路径
 * @returns {Promise<void>} 全部写回后 resolve
 */
async function stripJsDir(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      await stripJsDir(full)
      continue
    }
    if (!entry.name.endsWith('.js')) continue
    const raw = await readFile(full, 'utf8')
    const next = stripJsComments(raw)
    if (next !== raw) await writeFile(full, next)
    const checked = spawnSync(process.execPath, ['--check', full], { encoding: 'utf8' })
    if (checked.status !== 0) fail(`${path.relative(dist, full)} 去注释后语法错误：${(checked.stderr || '').trim()}`)
  }
}

async function main() {
  assertStripFixtures()

  // 1. plugin.json：tools 从 TOOL_DEFS 生成（唯一来源），再剥掉 development
  const raw = JSON.parse(await readFile(path.join(root, 'plugin.json'), 'utf8'))
  if ('tools' in raw) {
    fail('plugin.json 不应再手写 tools：工具 schema 的唯一来源是 src/core/tool-schemas.js')
  }

  const declared = Object.keys(TOOL_DEFS)
  const missing = TOOL_NAMES.filter((n) => !declared.includes(n))
  const extra = declared.filter((n) => !TOOL_NAMES.includes(n))
  if (missing.length) fail(`tool-schemas.js 缺少工具定义：${missing.join(', ')}`)
  if (extra.length) fail(`tool-schemas.js 多出未登记的工具：${extra.join(', ')}`)

  for (const name of declared) {
    const def = TOOL_DEFS[name]
    if (!def || typeof def.description !== 'string' || !def.description.trim()) {
      fail(`工具 ${name} 缺少 description`)
    }
    const s = def.inputSchema
    if (!s || typeof s !== 'object') fail(`工具 ${name} 的 inputSchema 必须是有效 JSON Schema 对象`)
    if (s.type !== 'object' || s.additionalProperties !== false) {
      fail(`工具 ${name} 的 inputSchema 必须是 object 且 additionalProperties=false`)
    }
    if (s.required && !s.required.every((k) => k in (s.properties || {}))) {
      fail(`工具 ${name} 的 required 里有未声明的字段`)
    }
  }

  const manifest = {
    main: raw.main,
    logo: raw.logo,
    preload: raw.preload,
    pluginSetting: raw.pluginSetting,
    features: raw.features,
    tools: TOOL_DEFS
  }
  if ('development' in manifest) fail('development 字段没有被剥掉')
  await writeFile(path.join(dist, 'plugin.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  // 2. preload（CommonJS，独立 package.json 声明 type）
  // 源码保留注释；产物去掉。只删注释，不压缩、不改名，避免变成审核拒绝的单行包。
  await cp(path.join(root, 'preload'), path.join(dist, 'preload'), { recursive: true })
  await stripJsDir(path.join(dist, 'preload'))

  // 2.1 shared/：preload 的 lib/exts.js 用 require('../../shared/exts.json') 读它，
  // 前端的 src/core/paths.js 读的是同一份文件（构建时内联进 JS）。产物里必须带上。
  await cp(path.join(root, 'shared'), path.join(dist, 'shared'), { recursive: true })

  // 3. logo
  await cp(path.join(root, 'logo.png'), path.join(dist, 'logo.png'))

  // 4. 校验产物
  const required = ['index.html', 'plugin.json', 'logo.png', 'preload/index.js', 'shared/exts.json', 'shared/tool-names.json']
  for (const file of required) {
    const full = path.join(dist, file)
    const st = await stat(full).catch(() => null)
    if (!st) fail(`产物缺少 ${file}`)
  }

  // preload 安全基线：白名单模块必须在、版本号必须和新前端匹配，防止「前端改了 preload 忘了拷」
  const preloadSrc = await readFile(path.join(dist, 'preload/index.js'), 'utf8')
  if (!preloadSrc.includes("require('./lib/guard')")) fail('preload/index.js 没有接入路径白名单（lib/guard）')
  const ffmpegSrc = await readFile(path.join(dist, 'preload/lib/ffmpeg.js'), 'utf8')
  if (!ffmpegSrc.includes("require('./argswhitelist')")) fail('preload 缺少参数白名单接入')
  const guardFile = await stat(path.join(dist, 'preload/lib/guard.js')).catch(() => null)
  const whitelistFile = await stat(path.join(dist, 'preload/lib/argswhitelist.js')).catch(() => null)
  if (!guardFile || !whitelistFile) fail('产物缺少 preload/lib/guard.js 或 argswhitelist.js')

  // 扩展名数据：音频/视频清单唯一来源是 shared/exts.json，plugin.json 的文件关联列表必须与它一致。
  // 这两处以前是三份手抄（preload、前端、plugin.json），现在数据只剩一份，这里守住「清单别漂」。
  const extsRaw = JSON.parse(await readFile(path.join(root, 'shared/exts.json'), 'utf8'))
  const audio = extsRaw.audio
  const video = extsRaw.video
  for (const [label, list] of [['audio', audio], ['video', video]]) {
    if (!Array.isArray(list) || !list.length) fail(`shared/exts.json 的 ${label} 必须是非空数组`)
    const bad = list.filter((e) => typeof e !== 'string' || !/^[a-z0-9]{1,8}$/.test(e))
    if (bad.length) fail(`shared/exts.json 的 ${label} 里有非法扩展名：${bad.join(', ')}`)
    if (new Set(list).size !== list.length) fail(`shared/exts.json 的 ${label} 有重复项`)
  }
  const wantExts = [...audio, ...video]
  const filesCmd = (manifest.features || [])
    .flatMap((f) => f.cmds || [])
    .find((c) => c && c.type === 'files')
  if (!filesCmd) fail('plugin.json 的 features 里没有 files 类型的命令')
  const gotExts = filesCmd.extensions || []
  const lost = wantExts.filter((e) => !gotExts.includes(e))
  const extraExts = gotExts.filter((e) => !wantExts.includes(e))
  if (lost.length || extraExts.length) {
    fail(`plugin.json 的文件关联扩展名与 shared/exts.json 不一致：缺少 [${lost.join(', ')}] 多出 [${extraExts.join(', ')}]`)
  }

  const htmlRaw = await readFile(path.join(dist, 'index.html'), 'utf8')
  const html = stripHtmlComments(htmlRaw)
  if (html !== htmlRaw) await writeFile(path.join(dist, 'index.html'), html)
  if (!/src="\.\/assets\//.test(html)) fail('index.html 未使用相对路径引用资源（base 配置有误？）')

  const walk = async (dir) => {
    const out = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...(await walk(full)))
      else out.push(full)
    }
    return out
  }

  const files = await walk(dist)
  const binaries = files.filter((f) => /(^|[/\\])(ffmpeg|ffprobe|ffplay)(\.exe)?$/i.test(f))
  if (binaries.length) fail(`产物里不应包含 ffmpeg 二进制：${binaries.join(', ')}`)

  for (const file of files) {
    const ext = path.extname(file)
    if (ext !== '.js' && ext !== '.css' && ext !== '.html') continue
    const text = await readFile(file, 'utf8')
    const rel = path.relative(dist, file)
    if (ext === '.css') {
      if (text.includes('/*')) fail(`${rel} 仍含注释`)
      continue
    }
    if (ext === '.html') {
      if (stripHtmlComments(text) !== text) fail(`${rel} 仍含注释`)
      continue
    }
    if (stripJsComments(text) !== text) fail(`${rel} 仍含注释`)
  }

  let total = 0
  for (const f of files) total += (await stat(f)).size
  const mb = total / 1024 / 1024
  if (mb > 3) fail(`产物 ${mb.toFixed(2)}MB 超过 3MB 上限`)

  console.log(`✓ plugin.json 已生成（${declared.length} 个工具，无 development 字段）`)
  console.log(`✓ 扩展名数据 ${wantExts.length} 条，与 plugin.json 的文件关联列表一致`)
  console.log(`✓ 产物 ${files.length} 个文件，共 ${mb.toFixed(2)}MB`)
  console.log(`✓ 无 ffmpeg/ffprobe 二进制`)
  console.log(`\n下一步：uTools 开发者工具 → 选择目录 ${dist} → 打包`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
