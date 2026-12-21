import * as A from '../args.js'
import { out } from './shared.js'

export const visualize = {
  id: 'visualize',
  group: 'D',
  name: '频谱 / 波形图',
  desc: '导出一张频谱图或波形图',
  tool: 'audio_visualize',
  fields: [
    { key: 'kind', label: '类型', type: 'select', default: 'spectrum', options: [
      { value: 'spectrum', label: '频谱图' },
      { value: 'waveform', label: '波形图' }
    ] },
    { key: 'width', integer: true, label: '宽度', type: 'number', default: 1920, min: 320, max: 4096, step: 16 },
    { key: 'height', integer: true, label: '高度', type: 'number', default: 1080, min: 200, max: 2160, step: 16 }
  ],
  build(inputs, params, infos) {
    return inputs.map((input) => {
      const output = out(input, params, 'png', { suffix: params.suffix || `_${params.kind || 'spectrum'}` })
      return {
        input,
        ops: [
          {
            type: 'ffmpeg',
            args: A.visualize({
              input,
              output,
              kind: params.kind,
              width: params.width,
              height: params.height
            }),
            output,
            weight: 1,
            label: params.kind === 'waveform' ? '波形图' : '频谱图'
          }
        ]
      }
    })
  }
}
