import { describe, expect, it } from 'vitest'
import * as shared from '../src/index.ts'

// What setup and the extension may import. A name that disappears from this list breaks them, so removing one is
// a decision, not an accident.
const PUBLIC_API: string[] = ['fieldbookPaths']

describe('the package entry point', () => {
  it('exports exactly the public API', () => {
    expect(Object.keys(shared).sort()).toEqual([...PUBLIC_API].sort())
  })
})
