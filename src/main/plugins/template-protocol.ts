/**
 * 生成出来的插件入口与应用入口共用的 JSON-RPC 收发器。
 *
 * 宿主按行发请求、按行收结果，入口脚本只实现 activate / request 两个函数，
 * 其余协议细节（缓冲、串行、退出时不丢回复）都在这里。
 *
 * 单独一个文件是因为应用模板（app-templates/）也要拼同一段代码；
 * 留在 templates.ts 里会让 templates 与 app-templates 互相 import。
 */

export const PROTOCOL_HELPERS = String.raw`
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: id, result: result }) + '\n')
}

function replyError(id, code, message) {
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: id, error: { code: code, message: message } }) + '\n',
  )
}

async function handleLine(line) {
  let message = null
  try {
    message = JSON.parse(line)
  } catch (error) {
    return
  }
  if (!message || typeof message !== 'object') return
  const id = message.id
  const method = message.method
  const params = message.params && typeof message.params === 'object' ? message.params : {}
  try {
    if (method === 'plugin.activate') return reply(id, await activate(params))
    if (method === 'plugin.session') return reply(id, resolveSession(params))
    if (method === 'plugin.request') return reply(id, await request(params))
    if (method === 'plugin.deactivate') return reply(id, { ok: true })
    return replyError(id, 400, 'unknown method ' + String(method))
  } catch (error) {
    return replyError(id, 500, error instanceof Error ? error.message : String(error))
  }
}

function resolveSession() {
  return null
}

let buffer = ''
// Lines are handled one at a time: a request must never overtake the activate
// that sets up state, and replies must leave in the order they were produced.
let queue = Promise.resolve()
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) queue = queue.then(() => handleLine(line))
    index = buffer.indexOf('\n')
  }
})
// Set the exit code instead of calling process.exit(): stdout is a pipe here, and
// exiting early drops replies that have not been flushed yet.
process.stdin.on('end', () => {
  queue.then(() => {
    process.exitCode = 0
  })
})
`
