// A proxy between dsh and the test server, which config.json names as the server: it records the requests the model
// gets and the calls that reach the MCP endpoint, can answer that endpoint itself as a stand-in for Outcrop's web tools,
// and can answer the model itself, as a model that asks for a tool (the test server's fake engine asks for no tool
// the request does not offer). With the home, the agent and a gateway client it starts: the rig the chat and web search
// tests share.
import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, RequestListener, Server, ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { readFileSync } from 'node:fs'
import { expect } from 'vitest'
import { findOrStartAgent } from '../../src/agent/client.ts'
import type { AgentConnection } from '../../src/agent/client.ts'
import { saveConfig } from '../../src/config.ts'
import { parseServerCa, writeServerCa } from '../../src/server-ca.ts'
import { createSession, followSession, promptSession } from '../../src/gateway/api.ts'
import { GatewayClient } from '../../src/gateway/client.ts'
import type { EventChannel } from '../../src/gateway/client.ts'
import type { ApprovalInteraction, FollowFrame, SessionEvent } from '../../src/gateway/wire.ts'
import { turnEndOf } from '../../src/gateway/wire.ts'
import { eventually, makeHome, supervisorFor } from './helpers.ts'
import type { IntegrationSettings, TestHome } from './helpers.ts'

/** A request to the model, as the proxy saw it: its tools by name (`undefined`: none at all), and its messages. */
export interface ModelRequest {
  readonly session: string | undefined
  readonly tools: readonly string[] | undefined
  readonly messages: readonly { readonly role: string; readonly content: unknown }[]
}

/** A request to the MCP endpoint: its JSON-RPC method, whether it carried exactly this computer's token, the answer. */
export interface McpRequest {
  readonly method: string | undefined
  readonly tokenIsOurs: boolean
  readonly status: number
}

/**
 * A model request the proxy answers itself, as a model that asks for a tool: `[[force <tool> <json>]]` in the
 * person's message, on the first step of the turn only.
 */
const FORCED = /\[\[force (\S+) (\{.*?\})\]\]/

/** A Fieldbook home whose server is a proxy in front of the test server, with its agent and a gateway client. */
export class Rig {
  readonly model: ModelRequest[] = []
  readonly mcp: McpRequest[] = []
  /** Every approval dsh asked for, answered as `approve` says (allowed once, unless a test says otherwise). */
  readonly approvals: ApprovalInteraction[] = []
  approve: 'allowed-once' | 'rejected' = 'allowed-once'
  #events: EventChannel | undefined
  readonly #closers: (() => void)[] = []
  #proxy: Server | undefined
  home!: TestHome
  agent!: AgentConnection
  gw!: GatewayClient

  /**
   * Over HTTPS: every handshake that failed, by the error's code. A Node client that does not trust the certificate
   * closes the connection, which the proxy sees as ECONNRESET, as it sees a client that went away mid-handshake.
   */
  readonly tlsErrors: string[] = []

  /** `stand-in`: the proxy answers /tools/mcp itself; `server`: it passes it on to the test server. */
  constructor(readonly mcpMode: 'stand-in' | 'server') {}

  /**
   * With `webSearch`, config.json's options.webSearch is on: the presets with web search get Outcrop's web tools. With
   * `https`, the proxy serves HTTPS with this key and certificate, and config.json names the authority that signed
   * it as the server's own (kept as setup keeps it), so that only Fieldbook's guard, inside dsh, can make dsh trust it.
   */
  async start(settings: IntegrationSettings, { webSearch = false, https }: { webSearch?: boolean; https?: { key: Buffer; cert: Buffer; ca: string } } = {}): Promise<void> {
    const token = readFileSync(settings.tokenFile, 'utf8').trim()
    const target = new URL(settings.server)
    const handler: RequestListener = (req, res) => {
      void readBody(req).then((body) => {
        const isOurs = req.headers.authorization === `Bearer ${token}`
        if (req.url?.startsWith('/tools/mcp') === true && this.mcpMode === 'stand-in') {
          const answer = standIn(req, body)
          this.mcp.push({ method: jsonMethod(body), tokenIsOurs: isOurs, status: answer.status })
          res.writeHead(answer.status, answer.body === undefined ? {} : { 'content-type': 'application/json' })
          res.end(answer.body)
          return
        }
        if (req.url?.startsWith('/v1/chat/completions') === true) {
          const request = JSON.parse(body.toString('utf8')) as { prompt_cache_key?: string; model?: string; tools?: { function?: { name?: string } }[]; messages: ModelRequest['messages'] }
          this.model.push({ session: request.prompt_cache_key, tools: request.tools?.map((tool) => tool.function?.name ?? ''), messages: request.messages })
          // Only in what came after the model last spoke: the person's message of this turn, and its context.
          const sinceModel = request.messages.slice(request.messages.findLastIndex((message) => message.role === 'assistant') + 1)
          const forced = sinceModel.at(-1)?.role === 'tool' ? undefined : sinceModel.map((message) => FORCED.exec(JSON.stringify(message.content).replace(/\\"/g, '"'))).find((found) => found !== null)
          if (forced !== undefined && forced !== null) {
            toolCallStream(res, request.model ?? 'model', forced[1] ?? '', forced[2] ?? '{}')
            return
          }
        }
        const onward = httpRequest({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: target.host } }, (answer) => {
          if (req.url?.startsWith('/tools/mcp') === true) this.mcp.push({ method: jsonMethod(body), tokenIsOurs: isOurs, status: answer.statusCode ?? 0 })
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(res)
        })
        onward.on('error', () => res.destroy())
        onward.end(body)
      })
    }
    if (https === undefined) this.#proxy = createServer(handler)
    else {
      const secure = createHttpsServer({ key: https.key, cert: https.cert }, handler)
      secure.on('tlsClientError', (error: NodeJS.ErrnoException) => this.tlsErrors.push(error.code ?? error.message))
      this.#proxy = secure
    }
    await new Promise<void>((resolve) => this.#proxy?.listen(0, '127.0.0.1', () => resolve()))
    this.home = await makeHome({ ...settings, server: `${https === undefined ? 'http' : 'https'}://127.0.0.1:${(this.#proxy.address() as AddressInfo).port}` })
    if (webSearch || https !== undefined) {
      // The supervisor writes the patch from config.json at each start.
      const config = JSON.parse(readFileSync(this.home.paths.configJson, 'utf8')) as Parameters<typeof saveConfig>[1]
      const ca = https === undefined ? undefined : parseServerCa(https.ca)
      if (ca !== undefined) await writeServerCa(this.home.paths.serverCa(ca.sha256), ca)
      await saveConfig(this.home.paths.configJson, {
        ...config,
        ...(ca === undefined ? {} : { server: { ...config.server, caSha256: ca.sha256 } }),
        options: { ...config.options, ...(webSearch ? { webSearch: true } : {}) },
      })
    }
    this.agent = await findOrStartAgent(this.home.paths, { supervisor: supervisorFor(this.home), client: 'cli' })
    this.gw = await GatewayClient.signIn(this.agent.launchUrl)
    this.#events = await this.gw.openEvents({
      onInteraction: (interaction, channel) => {
        if (interaction.kind !== 'approval') return
        this.approvals.push(interaction)
        void channel.answerApproval(interaction.eventId, this.approve)
      },
    })
  }

  async stop(): Promise<void> {
    for (const close of this.#closers) close()
    this.#events?.close()
    this.gw?.close()
    await this.agent?.dispose()
    await this.home?.remove()
    this.#proxy?.closeAllConnections()
    await new Promise<void>((resolve) => (this.#proxy === undefined ? resolve() : this.#proxy.close(() => resolve())))
  }

  /** A session of a preset, prompted once per message, each turn followed to its end. */
  async run(preset: string, prompts: readonly string[]): Promise<{ sessionId: string; events: SessionEvent[] }> {
    const { sessionId, agentPreset } = await createSession(this.gw, { cwd: this.home.project, agentPreset: preset })
    expect(agentPreset).toBe(preset)
    const frames: FollowFrame[] = []
    const stream = await followSession(this.gw, sessionId, { onFrame: (frame) => frames.push(frame) })
    this.#closers.push(() => stream.close())
    const events = (): SessionEvent[] => frames.flatMap((frame) => (frame.type === 'event' ? [frame.event] : []))
    for (const [index, prompt] of prompts.entries()) {
      await promptSession(this.gw, { sessionId, content: prompt })
      await eventually(() => events().filter((event) => turnEndOf(event) !== undefined).length > index, 120_000, 'the turn to end')
    }
    return { sessionId, events: events() }
  }

  requestsOf(sessionId: string): ModelRequest[] {
    return this.model.filter((request) => request.session === sessionId)
  }
}

export const toolResults = (events: readonly SessionEvent[]): string[] => events.filter((event) => event.type === 'tool/result').map((event) => JSON.stringify(event.data))

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function jsonMethod(body: Buffer): string | undefined {
  try {
    const value = JSON.parse(body.toString('utf8')) as { method?: unknown }
    return typeof value.method === 'string' ? value.method : undefined
  } catch {
    return undefined
  }
}

/** An answer in the form of the OpenAI-compatible streaming API: the model asks for one tool, and stops. */
function toolCallStream(res: ServerResponse, model: string, name: string, args: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = (choice: unknown, usage?: unknown): string => `data: ${JSON.stringify({ id: 'forced', object: 'chat.completion.chunk', created: 0, model, choices: [choice], ...(usage === undefined ? {} : { usage }) })}\n\n`
  res.write(chunk({ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_forced_${name}`, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }))
  res.write(chunk({ index: 0, delta: {}, finish_reason: 'tool_calls' }, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }))
  res.end('data: [DONE]\n\n')
}

/**
 * A stand-in for Outcrop's MCP endpoint (Streamable HTTP, answering in JSON): its two tools, each answering one line
 * that names the tool and its arguments. A GET (the server's own stream) is refused, as a server without one does.
 */
function standIn(req: IncomingMessage, body: Buffer): { status: number; body?: string } {
  if (req.method !== 'POST') return { status: 405 }
  let message: { id?: unknown; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: unknown } }
  try {
    message = JSON.parse(body.toString('utf8')) as typeof message
  } catch {
    return { status: 400 }
  }
  if (message.id === undefined) return { status: 202 }
  const reply = (result: unknown): { status: number; body: string } => ({ status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) })
  switch (message.method) {
    case 'initialize':
      return reply({ protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'outcrop-stand-in', version: '1' } })
    case 'tools/list':
      return reply({
        tools: [
          { name: 'web_search', description: 'Search the web.', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
          { name: 'open_page', description: 'Read a page from the results.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
        ],
      })
    case 'tools/call':
      return reply({ content: [{ type: 'text', text: `Stand-in result for ${message.params?.name ?? '?'}: ${JSON.stringify(message.params?.arguments)}` }] })
    default:
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }) }
  }
}
