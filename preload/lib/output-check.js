'use strict'

const fs = require('node:fs')
const path = require('node:path')
const guard = require('./guard')

// 只读取必要的头尾和块长度，长音频不整段载入或再次解码。
async function readAt(handle, position, length) {
  const bytes = Buffer.alloc(length)
  const { bytesRead } = await handle.read(bytes, 0, length, position)
  if (bytesRead !== length) throw new Error('文件被截断')
  return bytes
}

async function validContainer(handle, ext, size) {
  const head = await readAt(handle, 0, 12)
  const tag = head.toString('latin1', 0, 4)
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return head.readUInt16BE() === 0xffd8 && (await readAt(handle, size - 2, 2)).readUInt16BE() === 0xffd9
    case '.png':
      return head.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
        (await readAt(handle, size - 12, 12)).toString('hex') === '0000000049454e44ae426082'
    case '.wav': {
      if (!['RIFF', 'RF64'].includes(tag) || head.toString('latin1', 8) !== 'WAVE') return false
      const declared = head.readUInt32LE(4)
      if (declared !== 0xffffffff && declared + 8 > size) return false
      // 跳过 fmt、LIST 等非音频块，不能只看 WAV 头，空音频也有容器头。
      let pos = 12
      for (let i = 0; i < 128 && pos + 8 <= size; i++) {
        const chunk = await readAt(handle, pos, 8)
        const len = chunk.readUInt32LE(4)
        pos += 8
        if (chunk.toString('latin1', 0, 4) === 'data') {
          return len > 0 && pos < size && (len === 0xffffffff || pos + len <= size)
        }
        pos += len + (len % 2)
      }
      return false
    }
    case '.m4a': {
      if (head.toString('latin1', 4, 8) !== 'ftyp') return false
      let movie = false
      let audio = false
      let pos = 0
      // 兼容 faststart 以及 moov 在文件尾的流复制结果。
      for (let i = 0; i < 128 && pos + 8 <= size; i++) {
        const box = await readAt(handle, pos, 8)
        const type = box.toString('latin1', 4)
        const len = box.readUInt32BE()
        const bytes = len === 1 ? Number((await readAt(handle, pos + 8, 8)).readBigUInt64BE()) : len || size - pos
        const header = len === 1 ? 16 : 8
        if (bytes < header || pos + bytes > size) return false
        if (type === 'moov' && bytes > header) movie = true
        if (type === 'mdat' && bytes > header) audio = true
        pos += bytes
      }
      return movie && audio && pos === size
    }
    case '.flac': {
      if (tag !== 'fLaC') return false
      let pos = 4
      for (let i = 0; i < 256 && pos + 4 <= size; i++) {
        const block = await readAt(handle, pos, 4)
        pos += 4 + block.readUIntBE(1, 3)
        if (block[0] & 0x80) return pos + 6 <= size && ((await readAt(handle, pos, 2)).readUInt16BE() & 0xfffe) === 0xfff8
      }
      return false
    }
    case '.mp3':
    case '.aac': {
      // ID3 中可能包含很大的封面，直接定位到标签后第一帧。
      let pos = 0
      if (tag.startsWith('ID3')) {
        pos = 10 + head.subarray(6, 10).reduce((n, byte) => n * 128 + (byte & 127), 0)
      }
      const frame = pos ? await readAt(handle, pos, 7) : head
      if ((frame.readUInt16BE() & 0xffe0) !== 0xffe0) return false
      if (ext === '.mp3') return size > pos + 4
      const len = (frame.readUInt32BE(2) >>> 5) & 0x1fff
      return len >= 7 && pos + len <= size
    }
    case '.opus':
    case '.ogg': {
      if (tag !== 'OggS') return false
      const length = Math.min(size, 65536)
      const tail = await readAt(handle, size - length, length)
      const pos = tail.lastIndexOf('OggS')
      return pos >= 0 && pos + 27 <= length && Boolean(tail[pos + 5] & 4)
    }
    default:
      return true
  }
}

// 仅在获准覆盖本次产物时记录旧文件，进程未写入时保留原来的结果。
function outputStamp(file) {
  const target = guard.assertReadFile(file)
  if (!target.ok) return null
  const stat = fs.statSync(target.path, { bigint: true, throwIfNoEntry: false })
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
}

/** 两条后端在进程正常结束后统一检查，分析任务没有文件，不经过这里。 */
async function verifyOutput(file) {
  const target = guard.assertReadFile(file)
  let handle
  try {
    if (!target.ok) throw new Error(target.message)
    handle = await fs.promises.open(target.path, 'r')
    const stat = await handle.stat()
    if (!stat.isFile() || !stat.size) throw new Error('没有生成有效文件')
    if (!await validContainer(handle, path.extname(file).toLowerCase(), stat.size)) {
      throw new Error('格式不符、缺少数据或文件被截断')
    }
  } catch (err) {
    throw Object.assign(new Error(`输出校验失败（${path.basename(file)}）：${err.message}`), { code: 'EOUTPUT_INVALID' })
  } finally {
    await handle?.close()
  }
}

module.exports = { verifyOutput, outputStamp }
