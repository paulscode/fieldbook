// What the message box offers to send, beyond the editor's own chips: what the person attached (a file picked with @
// or from the Explorer, a selection from the editor's menu, the problems, the changes, a picture), each kept by the
// host with what it carries, for one folder: a chip attached for one folder of a workspace is never offered, nor
// sent, with a session of another. And what each chip costs, worked out once (PLAN §4.7).
import { randomUUID } from 'node:crypto'
import { chipKey } from '../../shared/model.ts'
import type { ChipCost, ContextChip } from '../../shared/model.ts'
import { inlineCost, INLINE_TOKENS, namedCost, tokensOf, tokensOfBytes } from './estimate.ts'
import { readForMessage } from './files.ts'
import type { NoFollowMethod } from '@fieldbook/shared'
import type { Picture } from './images.ts'
import { megabytes } from './images.ts'

/** What an attached chip carries, made when it was attached; a file's text is read when the message goes. */
export type Payload =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'picture'; readonly picture: Picture }

interface Attached {
  readonly folder: string
  readonly chip: ContextChip
  readonly payload: Payload | undefined
  readonly cost: ChipCost | undefined
}

/** The most chips attached at once, for one folder. */
export const MAX_ATTACHED = 20

export class Attachments {
  #items: Attached[] = []

  /** A new id for something the host made: the page names it by this, and cannot make one up. */
  static id(): string {
    return randomUUID()
  }

  /** Attach a chip for a folder, with what it carries: the same chip again replaces it. */
  add(folder: string, chip: ContextChip, payload?: Payload, cost?: ChipCost): void {
    const key = chipKey(chip)
    const others = this.#items.filter((item) => !(item.folder === folder && chipKey(item.chip) === key))
    this.#items = [...others, { folder, chip, payload, cost }].slice(-MAX_ATTACHED * 4)
    const mine = this.#items.filter((item) => item.folder === folder)
    if (mine.length > MAX_ATTACHED) {
      const drop = mine[0]
      this.#items = this.#items.filter((item) => item !== drop)
    }
  }

  /** Take back a chip of a folder's. @returns whether it was there. */
  remove(folder: string, key: string): boolean {
    const before = this.#items.length
    this.#items = this.#items.filter((item) => !(item.folder === folder && chipKey(item.chip) === key))
    return this.#items.length < before
  }

  /** A folder's chips, in the order attached. */
  chips(folder: string): readonly ContextChip[] {
    return this.#items.filter((item) => item.folder === folder).map((item) => item.chip)
  }

  /** What an attached chip of the folder carries, and its cost: only a chip the host attached for this folder. */
  find(folder: string, chip: ContextChip): { readonly payload: Payload | undefined; readonly cost: ChipCost | undefined } | undefined {
    const key = chipKey(chip)
    return this.#items.find((item) => item.folder === folder && chipKey(item.chip) === key)
  }

  /** The costs known of a folder's chips. */
  costs(folder: string): ChipCost[] {
    return this.#items.flatMap((item) => (item.folder === folder && item.cost !== undefined ? [item.cost] : []))
  }

  /** What went with a message: no longer offered. */
  sent(folder: string, chips: readonly ContextChip[]): void {
    const keys = new Set(chips.map(chipKey))
    this.#items = this.#items.filter((item) => !(item.folder === folder && keys.has(chipKey(item.chip))))
  }

  clear(): void {
    this.#items = []
  }
}

/** The cost of text that goes in the message. */
export function textCost(chip: ContextChip, text: string, readsPerSecond: number | undefined): ChipCost {
  const tokens = tokensOf(text)
  const said = inlineCost(tokens, readsPerSecond)
  return { key: chipKey(chip), tokens, inline: true, text: said, detail: `Put in the message: ${said}.` }
}

/** The cost of a picture: the server counts a picture its own way, which nothing here knows before it is sent. */
export function pictureCost(chip: ContextChip, picture: Picture): ChipCost {
  return { key: chipKey(chip), tokens: 0, inline: true, text: `a picture, ${megabytes(picture.bytes)}`, detail: `A picture of ${megabytes(picture.bytes)}, sent with the message: the server counts what it costs itself, once it has it.` }
}

/**
 * The cost of a file: in the message when it is small text, named otherwise; `undefined` when it cannot be sent at
 * all (not inside the folder). Reads at most the inline limit of it.
 * @param method - how the file is reached without a link on the way (readForMessage): this system's when left out.
 */
export async function fileCost(folder: string, chip: Extract<ContextChip, { kind: 'file' }>, readsPerSecond: number | undefined, method?: NoFollowMethod): Promise<ChipCost | undefined> {
  // Only what it costs: a cloud file's content is not fetched for that (Windows).
  const content = await readForMessage(folder, chip.path, undefined, method, { hydrate: false })
  const key = chipKey(chip)
  switch (content.kind) {
    case 'text': {
      const tokens = tokensOf(content.text)
      if (tokens > INLINE_TOKENS) return { key, tokens: 0, inline: false, ...namedCost(tokens) }
      const said = inlineCost(tokens, readsPerSecond)
      return { key, tokens, inline: true, text: said, detail: `Small enough to put in the message: ${said}.` }
    }
    case 'large':
      return { key, tokens: 0, inline: false, ...namedCost(tokensOfBytes(content.bytes)) }
    case 'binary':
      return { key, tokens: 0, inline: false, text: 'named, not sent (not text)', detail: 'It is not text: it is named, and the model looks at it with its own tools if it needs to.' }
    case 'other':
      return { key, tokens: 0, inline: false, text: 'named, not sent', detail: `It is named only (${content.why}): the model looks at it with its own tools if it needs to.` }
    case 'refused':
      return undefined
  }
}

/**
 * Costs of the chips the editor offers (its file, its selection), worked out in the background once each and kept a
 * while: `get` gives what is known now, and asks `changed` to draw again when more is.
 */
export class CostBook {
  readonly #known = new Map<string, ChipCost | 'working'>()
  readonly #changed: () => void

  constructor(changed: () => void) {
    this.#changed = changed
  }

  /** The cost of a chip of a folder, when known; worked out with `work` the first time it is asked. */
  get(folder: string, chip: ContextChip, version: string, work: () => Promise<ChipCost | undefined>): ChipCost | undefined {
    const key = `${folder}\0${version}\0${chipKey(chip)}`
    const known = this.#known.get(key)
    if (known === 'working') return undefined
    if (known !== undefined) return known
    this.#known.set(key, 'working')
    if (this.#known.size > 200) this.#known.delete(this.#known.keys().next().value as string)
    void work()
      .catch(() => undefined)
      .then((cost) => {
        if (cost === undefined) this.#known.delete(key)
        else this.#known.set(key, cost)
        if (cost !== undefined) this.#changed()
      })
    return undefined
  }

  clear(): void {
    this.#known.clear()
  }
}
