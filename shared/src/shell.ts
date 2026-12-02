// Writing a value into a POSIX shell command or script so that the shell reads back exactly that value.

/**
 * Quote one word for `sh`. Inside single quotes the shell changes nothing, so the only character that needs care
 * is the single quote itself, written as `'\''` (close the quotes, an escaped quote, open them again).
 * @returns the word in single quotes; spaces, `$`, backslashes and double quotes come through as they are.
 * @throws when the word contains a line break or a NUL. A line break would be legal inside quotes, but nothing
 * here is meant to span lines, and a generated script stays one statement to a line.
 */
export function shellQuote(word: string): string {
  if (/[\n\r\0]/.test(word)) throw new Error('A value with a line break in it cannot be written into a shell command.')
  return `'${word.replaceAll("'", "'\\''")}'`
}
