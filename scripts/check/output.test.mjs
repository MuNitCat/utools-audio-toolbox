/** 模拟宿主正常退出但输出不完整，走真实参数校验和进程管理。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { convert, visualize, extractCover } from '../../src/core/args.js'

const require = createRequire(import.meta.url)
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-output-'))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.AUDIO_BATCH_NO_WARMUP = '1'
let contents
global.window = { utools: {
  getPluginTempPath: () => root,
  runFFmpeg: async (args) => {
    if (contents !== null) fs.writeFileSync(args.at(-1), contents)
  }
} }
try {
  const guard = require('../../preload/lib/guard.js')
  const binaries = require('../../preload/lib/binaries.js')
  binaries.ffmpegPath = () => ''
  const { run } = require('../../preload/lib/ffmpeg.js')
  const input = path.join(root, 'source.wav')
  fs.writeFileSync(input, '模拟源文件')
  guard.grantPaths(input)
  const check = async (format, data) => {
    contents = data
    const output = path.join(root, 'result.' + format)
    const command = format === 'png' ? visualize({ input, output })
      : format === 'jpg' ? extractCover({ input, output }) : convert({ input, output, format })
    await assert.rejects(run('output-test', command), { code: 'EOUTPUT_INVALID' })
  }
  await check('wav', null)
  await check('wav', '')
  await check('wav', Buffer.from('RIFFxxxxWAVEdata0000'))
  await check('m4a', Buffer.from('0000ftypM4A '))
  await check('flac', Buffer.from('fLaC00000000'))
  await check('mp3', Buffer.from('ID3000000000'))
  await check('ogg', Buffer.from('OggS00000000'))
  await check('aac', Buffer.alloc(32))
  await check('png', Buffer.from('89504e470d0a1a0a00000000', 'hex'))
  await check('jpg', Buffer.from('ffd800000000000000000000', 'hex'))
  const output = path.join(root, 'previous.jpg')
  const args = extractCover({ input, output })
  contents = Buffer.from('ffd80000000000000000ffd9', 'hex')
  await run('previous', args)
  const previous = contents
  contents = null
  await assert.rejects(run('unchanged', args), { code: 'EOUTPUT_INVALID', preserveOutput: true })
  assert.deepEqual(fs.readFileSync(output), previous)
  assert.equal(fs.readFileSync(input, 'utf8'), '模拟源文件')
  console.log('✓ 模拟宿主退出成功时仍能识别缺失、空白、格式错误及截断的输出')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
