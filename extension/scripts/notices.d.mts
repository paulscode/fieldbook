// Types for notices.mjs, which the build runs as plain JavaScript and the tests import.
export interface PackageNotice {
  readonly name: string
  readonly version: string
  readonly licence: string | undefined
  readonly files: readonly string[]
  readonly texts: readonly string[]
  readonly homepage: string | undefined
}

export function bundledPackageFolders(metafiles: readonly { readonly inputs: Record<string, unknown> }[], workingDirectory: string): string[]
export function packageNotice(folder: string): PackageNotice
export function noticesText(metafiles: readonly { readonly inputs: Record<string, unknown> }[], workingDirectory: string): string
