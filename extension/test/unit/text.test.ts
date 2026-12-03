import { describe, expect, it } from 'vitest'
import { hasHiddenCharacters, markLineBreaks, showControls } from '../../src/shared/text.ts'

describe('markLineBreaks', () => {
  it('marks every line break at the end of its line, empty lines included', () => {
    expect(markLineBreaks('a\n\nb')).toBe('a\u23CE\n\u23CE\nb')
    expect(markLineBreaks('one line')).toBe('one line')
  })
})

describe('showControls', () => {
  it('leaves an ordinary command as it is, line breaks and spaces included', () => {
    const command = 'npm install --save-dev vitest\ncd src && ls -la'
    expect(showControls(command)).toBe(command)
    expect(hasHiddenCharacters(command)).toBe(false)
  })

  it('names bidirectional controls, which reorder what follows them', () => {
    expect(showControls('ls \u202Etxt.exe')).toBe('ls ⟨U+202E⟩txt.exe')
    expect(showControls('a\u2066b\u2069')).toBe('a⟨U+2066⟩b⟨U+2069⟩')
    expect(showControls('\u061Cx')).toBe('⟨U+061C⟩x')
  })

  it('names control characters that hide text in a terminal', () => {
    expect(showControls('echo safe\rrm -rf ~')).toBe('echo safe⟨CR⟩rm -rf ~')
    expect(showControls('a\u001B[2Kb')).toBe('a⟨ESC⟩[2Kb')
    expect(showControls('a\tb\0c\u007Fd')).toBe('a⟨TAB⟩b⟨NUL⟩c⟨U+007F⟩d')
  })

  it('names characters that draw as nothing or as a plain space', () => {
    expect(showControls('rm\u00A0-rf')).toBe('rm⟨U+00A0⟩-rf')
    expect(showControls('a\u200Bb\u200Cc\u200Dd\uFEFFe')).toBe('a⟨U+200B⟩b⟨U+200C⟩c⟨U+200D⟩d⟨U+FEFF⟩e')
    expect(showControls('a\u2028b')).toBe('a⟨U+2028⟩b')
    expect(showControls('x\u3164y\u115Fz')).toBe('x⟨U+3164⟩y⟨U+115F⟩z')
    expect(showControls('a\u{E0041}b')).toBe('a⟨U+E0041⟩b')
    expect(showControls('a\u00ADb')).toBe('a⟨U+00AD⟩b')
  })
})
