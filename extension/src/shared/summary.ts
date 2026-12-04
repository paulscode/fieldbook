// A finished turn in one line, the same in the panel's summary and in the status line: "1 file changed · 3 min 12 s ·
// read 1,900 new tokens (18,200 reused) · wrote 640".
import type { TokenCount } from './model.ts'

/** What the line is made of. */
export interface TurnFigures {
  /** How many files the agent's file tools changed. */
  readonly files: number
  readonly durationMs: number | undefined
  readonly tokens: TokenCount | undefined
}

/** "1 file changed · 3 min 12 s · read 1,900 new tokens (18,200 reused) · wrote 640" */
export function turnFigures(figures: TurnFigures): string {
  const parts: string[] = []
  if (figures.files > 0) parts.push(figures.files === 1 ? '1 file changed' : `${figures.files} files changed`)
  if (figures.durationMs !== undefined) parts.push(duration(figures.durationMs))
  if (figures.tokens !== undefined) parts.push(`read ${count(figures.tokens.read)} new tokens (${count(figures.tokens.reused)} reused) · wrote ${count(figures.tokens.written)}`)
  return parts.join(' · ')
}

/** "59 s", "3 min 12 s", "4 min". */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  return seconds % 60 === 0 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
}

/** A count as people write it: 18,200. */
export function count(value: number): string {
  return value.toLocaleString('en-US')
}

/** "3 files changed (+42 −7)": what a turn changed in the folder, from its checkpoints. */
export function changedText(view: { readonly filesTotal: number; readonly added: number; readonly removed: number }): string {
  const files = view.filesTotal === 1 ? '1 file changed' : `${count(view.filesTotal)} files changed`
  return view.added + view.removed === 0 ? files : `${files} (+${count(view.added)} −${count(view.removed)})`
}
