// "How Fieldbook works", VS Code's walkthrough (package.json's `walkthroughs`, PLAN Phase 5): the three things that differ
// from Claude Code, each step with media made here (Markdown, or an SVG with a title), nothing fetched, and a command
// button only for a command Fieldbook contributes. The host opens it by the id VS Code gives it.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WALKTHROUGH } from '../../src/host/host.ts'

const EXTENSION = join(__dirname, '..', '..')

interface Step {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly media: { readonly markdown?: string; readonly svg?: string; readonly image?: string; readonly altText?: string }
  readonly completionEvents?: readonly string[]
}

const manifest = JSON.parse(readFileSync(join(EXTENSION, 'package.json'), 'utf8')) as {
  readonly publisher: string
  readonly name: string
  readonly activationEvents?: readonly string[]
  readonly contributes: {
    readonly commands: readonly { readonly command: string; readonly title: string }[]
    readonly views: Record<string, readonly { readonly id: string }[]>
    readonly walkthroughs: readonly { readonly id: string; readonly title: string; readonly description: string; readonly when?: string; readonly steps: readonly Step[] }[]
  }
}
const walkthrough = manifest.contributes.walkthroughs[0]
const steps = walkthrough?.steps ?? []
const commands = new Set(manifest.contributes.commands.map((command) => command.command))
const media = (step: Step): string => step.media.markdown ?? step.media.svg ?? step.media.image ?? ''

describe('the walkthrough', () => {
  it('is the one walkthrough, by the id the host opens', () => {
    expect(manifest.contributes.walkthroughs).toHaveLength(1)
    expect(`${manifest.publisher}.${manifest.name}#${walkthrough?.id ?? ''}`).toBe(WALKTHROUGH)
    // Shown wherever VS Code lists walkthroughs: no condition of its own.
    expect(walkthrough?.when).toBeUndefined()
  })

  it('covers the sandbox, the commands and the network, the status line and undo, in that order', () => {
    expect(steps.map((step) => step.id)).toEqual(['sandbox', 'network', 'status', 'undo'])
    expect(steps.map((step) => step.title)).toEqual(['Commands run in a sandbox', 'Commands and the network', 'The status line says what the server is doing', 'Review and undo what a turn changed'])
  })

  it('gives each step a command button only for a command Fieldbook contributes, and ticks it by one of them or the panel', () => {
    for (const step of steps) {
      const linked = [...step.description.matchAll(/\]\(command:([\w.]+)\)/g)].map((match) => match[1] ?? '')
      expect(linked.length, step.id).toBeGreaterThan(0)
      for (const id of linked) expect(commands.has(id), `${step.id}: ${id}`).toBe(true)
      // No other link: nothing the step would open on the web.
      expect(step.description.replace(/\]\(command:[\w.]+\)/g, '')).not.toMatch(/\]\(|https?:/)
      for (const event of step.completionEvents ?? []) {
        const [kind, id] = event.split(':')
        if (kind === 'onCommand') expect(commands.has(id ?? ''), event).toBe(true)
        else expect(event).toBe('onView:fieldbook.panel')
      }
    }
  })

  it("has its media in the extension's own media folder, Markdown or an SVG with words for a screen reader, and nothing fetched", () => {
    for (const step of steps) {
      const path = media(step)
      expect(path, step.id).toMatch(/^media\/walkthrough\/[\w-]+\.(md|svg)$/)
      expect(existsSync(join(EXTENSION, path)), path).toBe(true)
      expect(step.media.image, step.id).toBeUndefined()
      const content = readFileSync(join(EXTENSION, path), 'utf8')
      // No picture, address or script: nothing to fetch, nothing to run, no real data.
      expect(content, path).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg")/)
      expect(content, path).not.toMatch(/<image|<img|!\[|<script|<foreignObject|xlink:href|href=/i)
      if (path.endsWith('.svg')) {
        expect(step.media.altText, step.id).toMatch(/\w+ \w+/)
        expect(content).toMatch(/<svg [^>]*role="img"[^>]*aria-labelledby="title"/)
        expect(content).toMatch(/<title id="title">[^<]{40,}<\/title>/)
      }
    }
  })

  it('is opened by its own command, "How Fieldbook Works", and the extension is not activated at start-up to open it', () => {
    expect(manifest.contributes.commands.find((command) => command.command === 'fieldbook.showWalkthrough')?.title).toBe('How Fieldbook Works')
    expect(manifest.activationEvents ?? []).not.toContain('*')
    expect(manifest.activationEvents ?? []).not.toContain('onStartupFinished')
  })
})
