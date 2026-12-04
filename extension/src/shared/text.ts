// Making text show what it is. A command can look different from what it runs: a right-to-left override reorders
// what follows it, a carriage return or an escape can hide what came before in a terminal, a zero-width or
// non-breaking space changes how a shell splits words without showing. Where the panel draws what the model wrote or
// chose among Fieldbook's own words, such characters are named instead (`showControls`): the host does it for the
// texts it builds (a tool's title, the agent's reason, its questions, the session's title, the files a turn changed),
// and the panel for the paths it is sent raw because the host checks them (where a command runs, the file an approval
// is about and where it really is, the agent's working folder, a diff's file, the names of files read), and for the
// status line, a command's description and the to-do list. A command on an approval card goes further: every
// character outside printable ASCII is shown as its code point (`showCodePoints`), since a letter of another script
// can look exactly like a Latin one. The Markdown the model writes, and what a tool printed, are drawn as they are, as
// its own (inside its own box, so that combining marks stacked on a letter cannot draw over Fieldbook's words).

/**
 * Control characters (but the line break), format characters (bidirectional controls, zero-width characters, the
 * byte-order mark, tags), line and paragraph separators, spaces other than the plain one, every character Unicode
 * says is ignorable by default (variation selectors, fillers, the characters that draw as nothing although they are
 * letters), the Braille blank, and the combining marks drawn over the character before them (a stroke, a slash).
 */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}]|\u2800|[\u0334-\u0338]|[\u20D2\u20D3\u20E5\u20EA\u20EB]|[\u{E0100}-\u{E01EF}]/gu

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

/**
 * The text with every character but printable ASCII and the line break as its code point (`⟨U+043E⟩`, `⟨TAB⟩`): for
 * what runs, where a letter of another script can look exactly like a Latin one.
 */
export function showCodePoints(text: string): string {
  let out = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\n' || (code >= 0x20 && code <= 0x7e)) out += character
    else out += `\u27E8${NAMES[character] ?? `U+${code.toString(16).toUpperCase().padStart(4, '0')}`}\u27E9`
  }
  return out
}

/** The text with each line break marked at the end of its line (`⏎`): a run of empty lines shows as such. */
export function markLineBreaks(text: string): string {
  return text.replace(/\n/g, '\u23CE\n')
}

/** Whether the text has any character {@link showControls} would replace. */
export function hasHiddenCharacters(text: string): boolean {
  return showControls(text) !== text
}

/** Text for a VS Code Quick Pick: `$(name)` is its mark for an icon, escaped so that it is shown as it is written. */
export function noIcons(text: string): string {
  return text.replace(/\$\(/g, '\\$(')
}
