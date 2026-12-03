// Making text show what it is. A command can look different from what it runs: a right-to-left override reorders
// what follows it, a carriage return or an escape can hide what came before in a terminal, a zero-width or
// non-breaking space changes how a shell splits words without showing. The approval card shows every such character
// by name instead, so that the person approves exactly what they see.

/**
 * Control characters (but the line break), format characters (bidirectional controls, zero-width characters, the
 * byte-order mark, tags), line and paragraph separators, spaces other than the plain one, variation selectors, and
 * the characters that draw as nothing although they are letters.
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}]|\u115F|\u1160|\u3164|\uFFA0|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/gu

const NAMES: Readonly<Record<string, string>> = { '\t': 'TAB', '\r': 'CR', '\u001B': 'ESC', '\0': 'NUL' }

/** The text with every character that could hide or reorder what it says replaced by its name: `⟨U+202E⟩`, `⟨TAB⟩`. */
export function showControls(text: string): string {
  return text.replace(HIDDEN, (character) => {
    if (character === '\n' || character === ' ') return character
    const name = NAMES[character]
    if (name !== undefined) return `⟨${name}⟩`
    const code = character.codePointAt(0) ?? 0
    return `⟨U+${code.toString(16).toUpperCase().padStart(4, '0')}⟩`
  })
}

/** The text with each line break marked at the end of its line (`⏎`): a run of empty lines shows as such. */
export function markLineBreaks(text: string): string {
  return text.replace(/\n/g, '\u23CE\n')
}

/** Whether the text has any character {@link showControls} would replace. */
export function hasHiddenCharacters(text: string): boolean {
  return showControls(text) !== text
}
