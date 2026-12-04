// Web search, against the pinned dsh and the test server, with config.json's webSearch on.
//
// The test server is Outcrop's dev stack, whose token has no `web` scope: its /tools/mcp refuses it. So the web tools
// are tested twice: with a local stand-in for Outcrop's MCP endpoint (model-proxy.ts: two tools, `web_search` and
// `open_page`, which answer with a line of text), which shows the wiring end to end; and with the dev stack's own
// endpoint, which shows what happens when the server refuses the token there. Needs the variables of helpers.ts;
// skipped without them.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { eventually, integrationSettings, scripted } from './helpers.ts'
import { Rig, toolResults } from './model-proxy.ts'

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('web search, against the pinned dsh, with a stand-in for the web tools', () => {
  const rig = new Rig('stand-in')
  beforeAll(async () => {
    if (settings !== undefined) await rig.start(settings, { webSearch: true })
  })
  afterAll(() => rig.stop())

  it("gives a session of a preset with web search Outcrop's two web tools, from the configured server, with this computer's token", async () => {
    const { sessionId, events } = await rig.run('fieldbook-x', [`Look it up. ${scripted('mcp__web__web_search', { query: 'retry backoff' })}`, `Open it. ${scripted('mcp__web__open_page', { url: 'https://example.org/retry' })}`])
    const requests = rig.requestsOf(sessionId)
    expect(requests[0]?.tools).toEqual(expect.arrayContaining(['mcp__web__web_search', 'mcp__web__open_page', 'bash', 'working_directory']))
    // dsh's MCP resource tools come with any MCP client; they reach the same server (the stand-in offers no resources).
    expect(requests[0]?.tools?.filter((tool) => tool.includes('mcp'))).toEqual(['list_mcp_resource_templates', 'list_mcp_resources', 'mcp__web__open_page', 'mcp__web__web_search', 'read_mcp_resource'])
    expect(rig.mcp.filter((request) => request.method === 'tools/call')).toHaveLength(2)
    // Every request to the endpoint carried this computer's own token, which dsh filled in from its credentials file.
    expect(rig.mcp.length).toBeGreaterThan(2)
    expect(rig.mcp.every((request) => request.tokenIsOurs)).toBe(true)
    // What the web returned is a tool's result, which the model reads as it reads a file.
    const results = toolResults(events)
    expect(results[0]).toContain('Stand-in result for web_search: {\\"query\\":\\"retry backoff\\"}')
    expect(results[1]).toContain('Stand-in result for open_page: {\\"url\\":\\"https://example.org/retry\\"}')
    const last = requests.at(-1)?.messages.findLast((message) => message.role === 'tool')
    expect(JSON.stringify(last?.content)).toContain('Stand-in result for open_page')
  })

  it('connects to the MCP endpoint when the agent starts, once for each preset with web search, and not again for a session', async () => {
    // Read at the pin: dsh mounts a preset's MCP client when it loads the preset's definition.
    const connections = rig.mcp.filter((request) => request.method === 'initialize').length
    expect(connections).toBe(6)
    await rig.run('fieldbook-gx', [`Hello. ${scripted('working_directory', {})}`])
    expect(rig.mcp.filter((request) => request.method === 'initialize')).toHaveLength(connections)
  })

  it('gives a preset without web search no MCP tool, and reaches no MCP server from it', async () => {
    const calls = rig.mcp.filter((request) => request.method === 'tools/call').length
    const { sessionId, events } = await rig.run('fieldbook', [`Search. [[force mcp__web__web_search {"query":"anything"}]]`])
    for (const request of rig.requestsOf(sessionId)) expect(request.tools?.some((tool) => tool.includes('mcp'))).toBe(false)
    expect(toolResults(events)[0]).toContain('unknown tool \\"mcp__web__web_search\\"')
    expect(rig.mcp.filter((request) => request.method === 'tools/call')).toHaveLength(calls)
  })
})


describe.skipIf(settings === undefined)("web search, against the pinned dsh and the test server's own web tools, which refuse its token", () => {
  const rig = new Rig('server')
  beforeAll(async () => {
    if (settings !== undefined) await rig.start(settings, { webSearch: true })
  })
  afterAll(() => rig.stop())

  it('leaves a preset with web search without web tools when the server refuses the token for them, and the session works', async () => {
    // The dev stack's token has no `web` scope: its endpoint refused each connection dsh made when it started.
    await eventually(() => rig.mcp.length >= 6, 30_000, 'the connections dsh makes when it starts')
    expect(rig.mcp.every((request) => request.status === 401 || request.status === 403)).toBe(true)
    expect(rig.mcp.every((request) => request.tokenIsOurs)).toBe(true)
    const { sessionId, events } = await rig.run('fieldbook-gx', [`Where. ${scripted('working_directory', {})}`])
    const tools = rig.requestsOf(sessionId)[0]?.tools
    expect(tools).toEqual(expect.arrayContaining(['bash', 'working_directory', 'create_goal']))
    // No web tool; dsh's MCP resource tools are still offered, with nothing to list (they come with any MCP client).
    expect(tools?.some((tool) => tool.startsWith('mcp__'))).toBe(false)
    expect(tools?.filter((tool) => tool.includes('mcp'))).toEqual(['list_mcp_resource_templates', 'list_mcp_resources', 'read_mcp_resource'])
    expect(toolResults(events)[0]).toContain(rig.home.project)
  })
})

