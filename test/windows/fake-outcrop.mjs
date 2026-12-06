// A stand-in for Outcrop's server, for CI's windows job, where Outcrop's own dev stack (Python, with uvloop and Unix
// sockets) does not run: plain Node, nothing but its own modules. It answers as Outcrop's gateway answers Fieldbook
// (test/README.md, "CI"): /health, /v1/models with its token, and /v1/chat/completions as the dev stack's fake
// engine does, streamed or not: a user message with [[call NAME {json}]] gets those calls, one a round, then an answer
// that says what the tools returned; anything else, a few words. Its token is made here and written to a file.
//
//   node test/windows/fake-outcrop.mjs --port 18088 --token-file FILE
import { Buffer } from 'node:buffer'
import { randomBytes, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import process from 'node:process'

const args = process.argv.slice(2)
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const port = Number(option('--port', '18088'))
const tokenFile = option('--token-file', undefined)
if (tokenFile === undefined) {
  process.stderr.write('usage: node test/windows/fake-outcrop.mjs --port PORT --token-file FILE\n')
  process.exit(2)
}
const token = `oc_${randomBytes(24).toString('hex')}`
writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 })

const MODEL = 'qwen3.8-flash-next'
const HEALTH = { status: 'ok', service: 'strata', model: MODEL, max_context: 262144, images: true, loaded: true, api_key: true, auth: 'enforced', gateway: '0.1.0' }

/** A message's text, whether its content is a string or parts. */
function textOf(message) {
  if (typeof message?.content === 'string') return message.content
  return Array.isArray(message?.content) ? message.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join(' ') : ''
}

/** What the fake engine answers a request with: a tool call, or text. */
function script(request) {
  const messages = Array.isArray(request.messages) ? request.messages : []
  // The person's turn is the last run of user messages (dsh sends its reminders after the person's own as user
  // messages too; Outcrop's gateway folds them into one for the engine): their text, together.
  let lastUser = -1
  messages.forEach((message, index) => {
    if (message?.role === 'user' && messages[index - 1]?.role !== 'user') lastUser = index
  })
  let end = lastUser
  while (end + 1 < messages.length && messages[end + 1]?.role === 'user') end += 1
  const said = messages.slice(lastUser, end + 1).map(textOf).join('\n')
  if (lastUser >= 0 && Array.isArray(request.tools) && request.tools.length > 0) {
    const calls = [...said.matchAll(/\[\[call (\w+) (\{.*?\})\]\]/gs)].map((match) => ({ name: match[1], arguments: match[2] }))
    const done = messages.slice(end + 1).filter((message) => message?.role === 'tool')
    if (request.tool_choice !== 'none' && done.length < calls.length) return { call: calls[done.length] }
    if (done.length > 0 && calls.length > 0) return { text: `Answer from the tools [1]. saw: ${done.map((message) => textOf(message).slice(0, 120)).join(' | ')}` }
  }
  return { text: 'A short answer from the stand-in for Outcrop.' }
}

const server = createServer((request, response) => {
  const path = (request.url ?? '').split('?')[0]
  const json = (code, value) => response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  if (request.method === 'GET' && path === '/health') return json(200, HEALTH)
  if (request.headers.authorization !== `Bearer ${token}`) return json(401, { error: { message: 'invalid token' } })
  if (request.method === 'GET' && path === '/v1/models') return json(200, { object: 'list', data: [{ id: MODEL, object: 'model' }] })
  if (request.method !== 'POST' || path !== '/v1/chat/completions') return json(404, { error: { message: 'not found' } })
  const chunks = []
  request.on('data', (chunk) => chunks.push(chunk))
  request.on('end', () => {
    let body
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      return json(400, { error: { message: 'not JSON' } })
    }
    const id = `chatcmpl-${randomUUID().slice(0, 12)}`
    const answer = script(body)
    const finish = answer.call === undefined ? 'stop' : 'tool_calls'
    const usage = { prompt_tokens: Math.max(1, Math.round(JSON.stringify(body.messages ?? '').length / 4)), completion_tokens: 8, total_tokens: 0 }
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
    const toolCall = answer.call === undefined ? undefined : { index: 0, id: `call_${id.slice(9)}`, type: 'function', function: { name: answer.call.name, arguments: answer.call.arguments } }
    if (body.stream !== true) {
      return json(200, {
        id,
        object: 'chat.completion',
        model: MODEL,
        choices: [{ index: 0, message: { role: 'assistant', content: answer.text ?? '', ...(toolCall === undefined ? {} : { tool_calls: [{ id: toolCall.id, type: 'function', function: toolCall.function }] }) }, finish_reason: finish }],
        usage,
      })
    }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (delta, finishReason = null, extra = {}) => response.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model: MODEL, choices: [{ index: 0, delta, finish_reason: finishReason }], ...extra })}\n\n`)
    send({ role: 'assistant', content: '' })
    if (answer.text !== undefined) for (const word of answer.text.split(' ')) send({ content: `${word} ` })
    if (toolCall !== undefined) send({ tool_calls: [toolCall] })
    send({}, finish, { usage })
    response.end('data: [DONE]\n\n')
  })
})
server.listen(port, '127.0.0.1', () => process.stdout.write(`fake Outcrop on http://127.0.0.1:${port}\n`))
