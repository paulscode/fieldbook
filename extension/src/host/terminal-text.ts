// What the host types into a terminal for the person (setup, update, doctor): POSIX shell text on Linux and macOS;
// on Windows, PowerShell's, in a terminal that is Windows PowerShell whatever VS Code's default shell is
// (vscode-environment.ts), so that the text means the same everywhere.
import { shellQuote } from '@fieldbook/shared'

/** The shell the text is for. */
export type TerminalShell = 'posix' | 'powershell'

/** The shell for this system. */
export function terminalShell(platform: NodeJS.Platform = process.platform): TerminalShell {
  return platform === 'win32' ? 'powershell' : 'posix'
}

/** A word in PowerShell's single quotes, as it reads them: a quote mark (any of its four) doubled. */
export function powershellQuote(word: string): string {
  return `'${word.replace(/['\u2018\u2019\u201a\u201b]/g, (mark) => mark + mark)}'`
}

/** A program and its arguments, as a line to run: `'/path/fieldbook' doctor`, or `& 'C:\…\fieldbook.cmd' doctor`. */
export function commandLine(shell: TerminalShell, program: string, args: readonly string[]): string {
  const plain = (arg: string): boolean => /^[A-Za-z0-9_.:=/-]+$/.test(arg)
  if (shell === 'powershell') return ['&', powershellQuote(program), ...args.map((arg) => (plain(arg) ? arg : powershellQuote(arg)))].join(' ')
  return [shellQuote(program), ...args.map((arg) => (plain(arg) ? arg : shellQuote(arg)))].join(' ')
}

/** A line that prints `text` before what follows it on the same line (`printf`, or Write-Output). */
export function sayFirst(shell: TerminalShell, text: string): string {
  return shell === 'powershell' ? `Write-Output ${powershellQuote(text)}; ` : `printf '%s\\n' ${shellQuote(text)}; `
}

/** What to type where Fieldbook's command is not installed: a comment saying how to install it. */
export function notInstalledComment(shell: TerminalShell): string {
  return shell === 'powershell'
    ? "# Fieldbook's agent is not installed: unpack Fieldbook's setup bundle for Windows and run setup.cmd in it (its README says how)."
    : "# Fieldbook's agent is not installed: unpack Fieldbook's setup bundle and run ./setup.sh in it (its README says how)."
}
