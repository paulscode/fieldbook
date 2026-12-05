// Types for version.mjs, which runs as plain JavaScript and the tests import.
export const VERSION_PATTERN: RegExp
export function sourceVersion(repo?: string): string
export function changelogHas(text: string, version: string): boolean
export function versionProblems(repo?: string, options?: { readonly release?: boolean }): string[]
export function changelogDated(text: string, version: string): boolean
export function setVersion(version: string, repo?: string): void
export function changelogSection(text: string, version: string): string | undefined
