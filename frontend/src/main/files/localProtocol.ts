/**
 * 本地文件协议的主进程侧：把 scoder-file://local/<绝对路径> 映射回磁盘文件。
 *
 * 渲染进程拿到的是 URL（见 shared/files/localProtocol），这里负责解码与读取；
 * 路径必须是绝对路径，且 URL host 必须是固定的 local，避免被拼成跨盘/相对路径。
 */
import { net, protocol } from 'electron'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LOCAL_FILE_SCHEME, LOCAL_FILE_URL_PREFIX } from '../../shared/files/localProtocol'

/**
 * 注册协议方案。必须在 app ready 之前调用：
 * privileged 之后协议才会被当作 standard/secure 方案，也才能通过 fetch 读取 file:// 内容。
 */
export function registerLocalFileScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: LOCAL_FILE_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
    }
  ])
}

/** 把请求路径还原成磁盘绝对路径；不符合约定的 URL 返回 null */
function resolveRequestPath(requestUrl: string): string | null {
  let url: URL
  try {
    url = new URL(requestUrl)
  } catch {
    return null
  }
  if (`${url.protocol}//${url.host}` !== LOCAL_FILE_URL_PREFIX) {
    return null
  }
  let pathname: string
  try {
    pathname = decodeURIComponent(url.pathname)
  } catch {
    // 畸形百分号转义：不猜路径，直接当作非法请求
    return null
  }
  // Windows 盘符在 URL 里是 /C:/a/b.png，去掉前导斜杠才是绝对路径
  if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(pathname)) {
    pathname = pathname.slice(1)
  }
  return isAbsolute(pathname) ? pathname : null
}

/** 接管 scoder-file 请求：合法路径交给 net.fetch 读取，其余回 400/404，不抛到主进程 */
export function handleLocalFileRequests(): void {
  protocol.handle(LOCAL_FILE_SCHEME, async (request) => {
    const filePath = resolveRequestPath(request.url)
    if (filePath === null) {
      return new Response('Bad Request', { status: 400 })
    }
    try {
      return await net.fetch(pathToFileURL(filePath).toString())
    } catch {
      // 文件不存在/无权限：返回 404 让 <img> 走 onerror，而不是在主进程打印未捕获异常
      return new Response('Not Found', { status: 404 })
    }
  })
}
