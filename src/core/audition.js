import { audition } from './args.js'

// 读取试听 WAV 的 data 块，跳过可变长度的元数据。双声道中较大的峰值用于画波形。
export function waveform(bytes, columns = 480) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let pos = 12; pos + 8 <= view.byteLength;) {
    const size = view.getUint32(pos + 4, true)
    if (view.getUint32(pos) === 0x64617461) {
      const frames = Math.floor(Math.min(size, view.byteLength - pos - 8) / 4)
      if (!frames) break
      const peaks = new Float32Array(columns)
      for (let i = 0; i < frames; i++) {
        const offset = pos + 8 + i * 4
        const column = Math.floor(i * columns / frames)
        peaks[column] = Math.max(peaks[column], Math.abs(view.getInt16(offset, true)), Math.abs(view.getInt16(offset + 2, true)))
      }
      const scale = 46 / Math.max(1, ...peaks)
      const path = Array.from(peaks, (p, x) => {
        const y = Math.max(1, Math.round(p * scale))
        return `M${x} ${50 - y}v${2 * y}`
      }).join('')
      return { path, duration: frames / 24000 }
    }
    pos += 8 + size + (size % 2)
  }
  throw new Error('此位置没有可试听的音频')
}

export async function loadAudition(input, start, token) {
  const api = window.audioServices
  if (!api?.renderAudition) throw new Error('请完全退出插件并重新进入，载入新版试听功能')
  const bytes = await api.renderAudition(token, audition({ input, start, output: 'preview.wav' }))
  return { ...waveform(bytes), blob: new Blob([bytes], { type: 'audio/wav' }) }
}
