// A chat, against the pinned dsh and the test server: the requests the model gets carry no tools at all, and a call
// the model asks for anyway (the proxy of model-proxy.ts answers for it, as a model that asks for a tool) runs nothing.
// Needs the variables of helpers.ts; skipped without them.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CHAT_PRESET_ID } from '../../src/presets.ts'
import { integrationSettings, scripted } from './helpers.ts'
import { Rig, toolResults } from './model-proxy.ts'

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 })

const settings = integrationSettings()

describe.skipIf(settings === undefined)('a chat, against the pinned dsh', () => {
  const rig = new Rig('stand-in')
  beforeAll(async () => {
    // With web search on for the agent, so that there is an MCP server a chat could reach, and does not.
    if (settings !== undefined) await rig.start(settings, { webSearch: true })
  })
  afterAll(() => rig.stop())

  it('gives a chat no tool at all: the model is offered none, and a call it asks for anyway runs nothing', async () => {
    const before = rig.mcp.length
    const { sessionId, events } = await rig.run(CHAT_PRESET_ID, [
      `Make the file. [[force bash {"command":"echo ran > ran-by-chat.txt","description":"Make a file"}]]`,
      `Move. [[force working_directory {"cd":"/"}]]`,
      `Search. [[force mcp__web__web_search {"query":"anything"}]]`,
      `Read. [[force read {"path":"math.js"}]]`,
      // The test server's own fake engine, asked in its own words, asks for nothing it is not offered.
      `Run it. ${scripted('bash', { command: 'echo ran > ran-by-chat-2.txt', description: 'Make a file' })}`,
    ])
    const requests = rig.requestsOf(sessionId)
    expect(requests.length).toBeGreaterThanOrEqual(9)
    // Not an empty list: no tools at all.
    for (const request of requests) expect(request.tools).toBeUndefined()
    expect(existsSync(join(rig.home.project, 'ran-by-chat.txt'))).toBe(false)
    expect(existsSync(join(rig.home.project, 'ran-by-chat-2.txt'))).toBe(false)
    // dsh answered each call it was asked for with an error, and ran none.
    const results = toolResults(events)
    expect(results).toHaveLength(4)
    for (const [index, tool] of ['bash', 'working_directory', 'mcp__web__web_search', 'read'].entries()) expect(results[index]).toContain(`unknown tool \\"${tool}\\"`)
    expect(events.filter((event) => event.type === 'approval/asked')).toEqual([])
    // The chat reached no MCP server.
    expect(rig.mcp.slice(before).filter((request) => request.method === 'tools/call')).toEqual([])
  })
})
