// What VS Code sets on a webview's page for its theme: CSS variables on <html>, and a class on <body>. The values are
// those of VS Code 1.106's Dark Modern, Light Modern and Dark High Contrast (their theme files, and the colour
// registry's defaults for what a theme leaves out); a variable the theme leaves unset is left out here too, as VS Code
// does, so that the panel's fallbacks are what is tested.

export interface Theme {
  readonly name: 'light' | 'dark' | 'high-contrast'
  /** VS Code's body class: `vscode-light`, `vscode-dark`, `vscode-high-contrast`. */
  readonly bodyClass: string
  readonly colorScheme: 'light' | 'dark'
  readonly variables: Readonly<Record<string, string>>
}

const FONTS = {
  'font-family': 'system-ui, "Ubuntu", "Droid Sans", sans-serif',
  'font-size': '13px',
  'font-weight': 'normal',
  'editor-font-family': '"Droid Sans Mono", "monospace", monospace',
  'editor-font-size': '13px',
}

function vars(colours: Record<string, string>): Record<string, string> {
  const all: Record<string, string> = {}
  for (const [key, value] of Object.entries({ ...FONTS, ...colours })) all[`--vscode-${key.replace(/\./g, '-')}`] = value
  return all
}

export const DARK: Theme = {
  name: 'dark',
  bodyClass: 'vscode-dark',
  colorScheme: 'dark',
  variables: vars({
    foreground: '#cccccc',
    descriptionForeground: '#9d9d9d',
    errorForeground: '#f85149',
    focusBorder: '#0078d4',
    'sideBar.background': '#181818',
    'editor.background': '#1f1f1f',
    'button.background': '#0078d4',
    'button.foreground': '#ffffff',
    'button.hoverBackground': '#026ec1',
    'button.border': '#ffffff12',
    'button.secondaryBackground': '#313131',
    'button.secondaryForeground': '#cccccc',
    'button.secondaryHoverBackground': '#3c3c3c',
    'input.background': '#313131',
    'input.foreground': '#cccccc',
    'input.border': '#3c3c3c',
    'input.placeholderForeground': '#989898',
    'dropdown.background': '#313131',
    'dropdown.foreground': '#cccccc',
    'dropdown.border': '#3c3c3c',
    'textLink.foreground': '#4daafc',
    'textLink.activeForeground': '#4daafc',
    'textCodeBlock.background': '#2b2b2b',
    'textBlockQuote.background': '#2b2b2b',
    'textBlockQuote.border': '#616161',
    'editorWidget.background': '#202020',
    'editorWidget.foreground': '#cccccc',
    'editorWidget.border': '#454545',
    'editorHoverWidget.background': '#202020',
    'editorHoverWidget.foreground': '#cccccc',
    'editorHoverWidget.border': '#454545',
    'widget.border': '#313131',
    'widget.shadow': '#0000005c',
    'panel.border': '#2b2b2b',
    'sideBarSectionHeader.border': '#2b2b2b',
    'badge.background': '#616161',
    'badge.foreground': '#f8f8f8',
    'editorWarning.foreground': '#cca700',
    'editorInfo.foreground': '#3794ff',
    'inputValidation.warningBorder': '#b89500',
    'inputValidation.errorBorder': '#be1100',
    'progressBar.background': '#0078d4',
    'diffEditor.insertedTextBackground': '#9ccc2c33',
    'diffEditor.removedTextBackground': '#ff000033',
    'list.hoverBackground': '#2a2d2e',
    'toolbar.hoverBackground': '#5a5d5e50',
    'testing.iconPassed': '#73c991',
    'charts.green': '#89d185',
    'charts.yellow': '#cca700',
  }),
}

export const LIGHT: Theme = {
  name: 'light',
  bodyClass: 'vscode-light',
  colorScheme: 'light',
  variables: vars({
    foreground: '#3b3b3b',
    descriptionForeground: '#3b3b3b',
    errorForeground: '#f85149',
    focusBorder: '#005fb8',
    'sideBar.background': '#f8f8f8',
    'editor.background': '#ffffff',
    'button.background': '#005fb8',
    'button.foreground': '#ffffff',
    'button.hoverBackground': '#0258a8',
    'button.border': '#0000001a',
    'button.secondaryBackground': '#e5e5e5',
    'button.secondaryForeground': '#3b3b3b',
    'button.secondaryHoverBackground': '#cccccc',
    'input.background': '#ffffff',
    'input.foreground': '#3b3b3b',
    'input.border': '#cecece',
    'input.placeholderForeground': '#767676',
    'dropdown.background': '#ffffff',
    'dropdown.foreground': '#3b3b3b',
    'dropdown.border': '#cecece',
    'textLink.foreground': '#005fb8',
    'textLink.activeForeground': '#005fb8',
    'textCodeBlock.background': '#f8f8f8',
    'textBlockQuote.background': '#f8f8f8',
    'textBlockQuote.border': '#e5e5e5',
    'editorWidget.background': '#f8f8f8',
    'editorWidget.foreground': '#3b3b3b',
    'editorWidget.border': '#c8c8c8',
    'editorHoverWidget.background': '#f8f8f8',
    'editorHoverWidget.foreground': '#3b3b3b',
    'editorHoverWidget.border': '#c8c8c8',
    'widget.border': '#e5e5e5',
    'widget.shadow': '#00000029',
    'panel.border': '#e5e5e5',
    'sideBarSectionHeader.border': '#e5e5e5',
    'badge.background': '#cccccc',
    'badge.foreground': '#3b3b3b',
    'editorWarning.foreground': '#bf8803',
    'editorInfo.foreground': '#1a85ff',
    'inputValidation.warningBorder': '#b89500',
    'inputValidation.errorBorder': '#be1100',
    'progressBar.background': '#005fb8',
    'diffEditor.insertedTextBackground': '#9ccc2c40',
    'diffEditor.removedTextBackground': '#ff000033',
    'list.hoverBackground': '#f2f2f2',
    'toolbar.hoverBackground': '#b8b8b850',
    'testing.iconPassed': '#73c991',
    'charts.green': '#388a34',
    'charts.yellow': '#bf8803',
  }),
}

/** Dark High Contrast: black, white, and borders where other themes have backgrounds. */
export const HIGH_CONTRAST: Theme = {
  name: 'high-contrast',
  bodyClass: 'vscode-high-contrast',
  colorScheme: 'dark',
  variables: vars({
    foreground: '#ffffff',
    descriptionForeground: '#ffffffb3',
    errorForeground: '#f48771',
    focusBorder: '#f38518',
    contrastBorder: '#6fc3df',
    contrastActiveBorder: '#f38518',
    'sideBar.background': '#000000',
    'editor.background': '#000000',
    'button.foreground': '#ffffff',
    'button.border': '#6fc3df',
    'button.secondaryForeground': '#ffffff',
    'input.background': '#000000',
    'input.foreground': '#ffffff',
    'input.border': '#6fc3df',
    'input.placeholderForeground': '#ffffffb3',
    'dropdown.background': '#000000',
    'dropdown.foreground': '#ffffff',
    'dropdown.border': '#6fc3df',
    'textLink.foreground': '#21a6ff',
    'textLink.activeForeground': '#21a6ff',
    'textCodeBlock.background': '#000000',
    'textBlockQuote.border': '#ffffff',
    'editorWidget.background': '#0c141f',
    'editorWidget.foreground': '#ffffff',
    'editorWidget.border': '#6fc3df',
    'editorHoverWidget.background': '#0c141f',
    'editorHoverWidget.foreground': '#ffffff',
    'editorHoverWidget.border': '#6fc3df',
    'widget.border': '#6fc3df',
    'panel.border': '#6fc3df',
    'badge.background': '#000000',
    'badge.foreground': '#ffffff',
    'editorWarning.foreground': '#ffd370',
    'editorInfo.foreground': '#3794ff',
    'inputValidation.warningBorder': '#6fc3df',
    'inputValidation.errorBorder': '#6fc3df',
    'progressBar.background': '#6fc3df',
    'diffEditor.insertedTextBorder': '#33ff2eff',
    'diffEditor.removedTextBorder': '#ff008f',
    'testing.iconPassed': '#73c991',
    'charts.green': '#89d185',
    'charts.yellow': '#ffd370',
  }),
}

export const THEMES: readonly Theme[] = [LIGHT, DARK, HIGH_CONTRAST]

/**
 * Dark, in a font wider than Ubuntu's, by name: DejaVu Sans, as Debian or Fedora without the Ubuntu font draw it, and
 * as CI's runners do. The tests of the dock's room run in both.
 */
export const DEJAVU: Theme = { ...DARK, variables: { ...DARK.variables, '--vscode-font-family': '"DejaVu Sans"' } }
