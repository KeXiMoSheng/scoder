/** Mermaid 图表渲染：懒加载官方 mermaid，并按当前应用主题生成渲染配置 */
import type { MermaidConfig } from 'mermaid'

type MermaidApi = (typeof import('mermaid'))['default']

/** 全局只加载一次；加载失败时清空以便下次重试 */
let mermaidPromise: Promise<MermaidApi> | null = null

function loadMermaid(): Promise<MermaidApi> {
  if (mermaidPromise === null) {
    mermaidPromise = import('mermaid')
      .then(({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          // 图表内容来自用户文档 / AI 输出：只允许安全链接，禁止点击回调与脚本
          securityLevel: 'strict',
          // 错误由调用方在图表容器内展示，避免 Mermaid 往页面 body 注入错误图
          suppressErrorRendering: true
        })
        return mermaid
      })
      .catch((error: unknown) => {
        mermaidPromise = null
        throw error
      })
  }
  return mermaidPromise
}

function readCssColor(style: CSSStyleDeclaration, name: string, fallback: string): string {
  return style.getPropertyValue(name).trim() || fallback
}

/**
 * 把应用 CSS 变量映射为 Mermaid 主题变量：
 * 节点 / 连线 / 文本 / 分组等颜色全部取自当前主题，明暗切换后由组件重绘。
 */
function buildMermaidConfig(host: HTMLElement): MermaidConfig {
  const root = document.documentElement
  const rootStyle = getComputedStyle(root)
  const hostStyle = getComputedStyle(host)
  const darkMode = root.dataset.themeKind !== 'light'

  const bg = readCssColor(rootStyle, '--bg', darkMode ? '#1e1e1e' : '#ffffff')
  const elevated = readCssColor(rootStyle, '--bg-elevated', bg)
  const hover = readCssColor(rootStyle, '--bg-hover', elevated)
  const border = readCssColor(rootStyle, '--border', hover)
  const text = readCssColor(rootStyle, '--text', darkMode ? '#d4d4d4' : '#1e1e1e')
  const textDim = readCssColor(rootStyle, '--text-dim', text)
  const parsedFontSize = Number.parseFloat(hostStyle.fontSize)

  return {
    theme: 'base',
    darkMode,
    fontFamily: hostStyle.fontFamily || 'system-ui, sans-serif',
    fontSize: Number.isFinite(parsedFontSize) && parsedFontSize > 0 ? parsedFontSize : 13,
    themeVariables: {
      darkMode,
      background: bg,
      primaryColor: elevated,
      primaryTextColor: text,
      primaryBorderColor: border,
      secondaryColor: hover,
      tertiaryColor: bg,
      lineColor: textDim,
      textColor: text,
      mainBkg: elevated,
      nodeBorder: border,
      nodeTextColor: text,
      clusterBkg: bg,
      clusterBorder: border,
      titleColor: text,
      edgeLabelBackground: bg,
      actorBkg: elevated,
      actorBorder: border,
      actorTextColor: text,
      actorLineColor: textDim,
      signalColor: text,
      signalTextColor: text,
      labelBoxBkgColor: elevated,
      labelBoxBorderColor: border,
      labelTextColor: text,
      loopTextColor: text,
      noteBkgColor: hover,
      noteBorderColor: border,
      noteTextColor: text,
      activationBkgColor: hover,
      activationBorderColor: border,
      classText: text,
      stateBkg: elevated,
      stateBorder: border,
      stateLabelColor: text,
      transitionColor: textDim,
      sequenceNumberColor: text
    }
  }
}

/**
 * 渲染单个 Mermaid 图表为 SVG。
 * id 用于隔离同一页面中的多张图，调用方需保证其在当前 DOM 内唯一。
 */
export async function renderMermaid(
  source: string,
  id: string,
  host: HTMLElement
): Promise<string> {
  const mermaid = await loadMermaid()
  const result = await mermaid.render(id, source, { id, config: buildMermaidConfig(host) })
  return result.svg
}
