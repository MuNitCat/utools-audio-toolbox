// 构建、页面和 preload 注册校验共用一份工具名清单。
import names from '../../shared/tool-names.json' with { type: 'json' }

export const TOOL_NAMES = Object.freeze(names)
