import { describe, expect, it } from 'vitest'
import { commandLine, notInstalledComment, powershellQuote, sayFirst, terminalShell } from '../../src/host/terminal-text.ts'

describe("what the host types into a terminal", () => {
  it('is POSIX shell text on Linux and macOS, as before', () => {
    expect(terminalShell('linux')).toBe('posix')
    expect(terminalShell('darwin')).toBe('posix')
    expect(commandLine('posix', '/home/you/.local/bin/fieldbook', ['setup', '--pair', '--web-search', 'on'])).toBe("'/home/you/.local/bin/fieldbook' setup --pair --web-search on")
    expect(sayFirst('posix', "VS Code's proxy")).toBe("printf '%s\\n' 'VS Code'\\''s proxy'; ")
    expect(notInstalledComment('posix')).toContain('./setup.sh')
  })

  it("is Windows PowerShell's on Windows: the call operator, single quotes doubled, setup.cmd", () => {
    expect(terminalShell('win32')).toBe('powershell')
    expect(commandLine('powershell', "C:\\Users\\O'Brien\\AppData\\Local\\Fieldbook\\bin\\fieldbook.cmd", ['doctor'])).toBe("& 'C:\\Users\\O''Brien\\AppData\\Local\\Fieldbook\\bin\\fieldbook.cmd' doctor")
    expect(commandLine('powershell', 'C:\\f.cmd', ['setup', '--pair', '--allow-switch', 'on'])).toBe("& 'C:\\f.cmd' setup --pair --allow-switch on")
    // PowerShell takes the typographic quote marks as quotes too: each doubled, so that none ends the string.
    expect(powershellQuote('a\u2019b; Remove-Item x')).toBe("'a\u2019\u2019b; Remove-Item x'")
    expect(sayFirst('powershell', "it's $HOME")).toBe("Write-Output 'it''s $HOME'; ")
    expect(notInstalledComment('powershell')).toContain('setup.cmd')
  })
})
