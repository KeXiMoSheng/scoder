/**
 * 本地文件自定义协议：主进程注册 scoder-file://，渲染进程用它加载本地图片等资源。
 *
 * 为什么不用 file://：开发态页面跑在 Vite 的 http://127.0.0.1 源上，Chromium 会把
 * http(s) 页面里的 file:// 子资源当成「Not allowed to load local resource」直接拦掉，
 * 于是同一份 Markdown 在开发态看不到本地图片、打包后（file:// 源）却正常。
 * 统一走自定义协议后，两种模式的行为完全一致。
 */
export const LOCAL_FILE_SCHEME = 'scoder-file'

/**
 * URL 前缀：standard 方案会把 URL 第一段当成 host，所以固定用 local 占位，
 * 真实路径放在 pathname 里（形如 scoder-file://local/home/me/a.png）。
 */
export const LOCAL_FILE_URL_PREFIX = `${LOCAL_FILE_SCHEME}://local`
