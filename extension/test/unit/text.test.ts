import { describe, expect, it } from 'vitest'
import { hasHiddenCharacters, markLineBreaks, noIcons, showCodePoints, showControls } from '../../src/shared/text.ts'

describe('showCodePoints', () => {
  it('keeps printable ASCII and line breaks, and shows every other character as its code point', () => {
    expect(showCodePoints('npm install @types/n\u043Ede\ncd ~')).toBe('npm install @types/n⟨U+043E⟩de\ncd ~')
    expect(showCodePoints('a\tb\rc\u001B[0m\u00E9')).toBe('a⟨TAB⟩b⟨CR⟩c⟨ESC⟩[0m⟨U+00E9⟩')
    expect(showCodePoints('\u{1F600}')).toBe('⟨U+1F600⟩')
  })
})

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

  it('names every character Unicode says is ignorable, the Braille blank, and marks drawn over a character', () => {
    for (const [character, name] of [
      ['\u034F', 'U+034F'],
      ['\u17B4', 'U+17B4'],
      ['\u17B5', 'U+17B5'],
      ['\u180B', 'U+180B'],
      ['\u180F', 'U+180F'],
      ['\u2800', 'U+2800'],
      ['\u0338', 'U+0338'],
      ['\u2064', 'U+2064'],
      ['\u{1D173}', 'U+1D173'],
    ]) {
      expect(showControls(`a${character}b`), name).toBe(`a⟨${name}⟩b`)
    }
    // Text in other scripts, with its own marks, is left as it is.
    expect(showControls('\u0915\u093F\u0924\u093E\u092C \u00E9t\u00E9 \u4E2D\u6587')).toBe('\u0915\u093F\u0924\u093E\u092C \u00E9t\u00E9 \u4E2D\u6587')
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

describe('a title in a VS Code Quick Pick', () => {
  it('shows an icon it names as the text it is', () => {
    expect(noIcons('$(arrow-right) Fake current')).toBe('\\$(arrow-right) Fake current')
    expect(noIcons('Costs $5 (each)')).toBe('Costs $5 (each)')
  })
})
