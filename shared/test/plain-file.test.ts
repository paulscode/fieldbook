import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NotPlainFileError, readPlainFile } from '../src/plain-file.ts'

let root = ''
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fieldbook-plain-file-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A named pipe: an ordinary read of it waits until something writes to it. */
function fifo(path: string): string {
  execFileSync('mkfifo', ['-m', '600', path])
  return path
}

const LIMIT = { maxBytes: 1024 }

describe('readPlainFile', () => {
  it('reads a plain file, and nothing when nothing is there', async () => {
    writeFileSync(join(root, 'a'), 'text\n')
    expect((await readPlainFile(join(root, 'a'), LIMIT))?.toString('utf8')).toBe('text\n')
    writeFileSync(join(root, 'empty'), '')
    expect(await readPlainFile(join(root, 'empty'), LIMIT)).toEqual(Buffer.alloc(0))
    expect(await readPlainFile(join(root, 'nothing'), LIMIT)).toBeUndefined()
  })

  // Each of these would hold an ordinary read, or give without end: refused at once, saying what is there.
  it.each([
    ['a named pipe', (path: string) => fifo(path), 'a named pipe'],
    ['a folder', (path: string) => mkdirSync(path), 'a folder'],
    [
      'a link to a plain file',
      (path: string) => {
        writeFileSync(join(root, 'target'), 'text\n')
        symlinkSync(join(root, 'target'), path)
      },
      'a symbolic link',
    ],
    ['a link to a named pipe', (path: string) => symlinkSync(fifo(join(root, 'pipe')), path), 'a symbolic link'],
  ])('refuses %s', async (_name, make, found) => {
    const path = join(root, 'it')
    make(path)
    const error = await readPlainFile(path, LIMIT).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(NotPlainFileError)
    expect(error).toMatchObject({ path, found, tooLarge: false, message: `${path} is ${found}, not a plain file.` })
  }, 2000)

  it('refuses a socket', async () => {
    const path = join(root, 'socket')
    const server: Server = createServer()
    await new Promise<void>((resolve) => server.listen(path, resolve))
    try {
      await expect(readPlainFile(path, LIMIT)).rejects.toMatchObject({ found: 'a socket' })
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  it('follows a link only when asked, and still reads nothing but a plain file at its end', async () => {
    writeFileSync(join(root, 'target'), 'text\n')
    symlinkSync(join(root, 'target'), join(root, 'link'))
    expect((await readPlainFile(join(root, 'link'), { ...LIMIT, followLink: true }))?.toString('utf8')).toBe('text\n')
    symlinkSync(fifo(join(root, 'pipe')), join(root, 'to-pipe'))
    await expect(readPlainFile(join(root, 'to-pipe'), { ...LIMIT, followLink: true })).rejects.toMatchObject({ found: 'a named pipe' })
    await expect(readPlainFile('/dev/zero', { ...LIMIT, followLink: true })).rejects.toMatchObject({ found: 'a device' })
    symlinkSync(join(root, 'loop'), join(root, 'loop'))
    await expect(readPlainFile(join(root, 'loop'), { ...LIMIT, followLink: true })).rejects.toMatchObject({ found: 'a link that leads nowhere' })
    // A link to nothing is nothing there.
    symlinkSync(join(root, 'nowhere'), join(root, 'dangling'))
    expect(await readPlainFile(join(root, 'dangling'), { ...LIMIT, followLink: true })).toBeUndefined()
  }, 2000)

  it('reads no more than maxBytes', async () => {
    writeFileSync(join(root, 'full'), 'x'.repeat(1024))
    expect(await readPlainFile(join(root, 'full'), LIMIT)).toHaveLength(1024)
    writeFileSync(join(root, 'over'), 'x'.repeat(1025))
    const error = await readPlainFile(join(root, 'over'), LIMIT).catch((thrown: unknown) => thrown)
    expect(error).toMatchObject({ tooLarge: true, found: 'larger than 1 KiB', message: `${join(root, 'over')} is larger than 1 KiB, more than Fieldbook reads there.` })
    writeFileSync(join(root, 'big'), Buffer.alloc(3 * 1024 * 1024))
    await expect(readPlainFile(join(root, 'big'), { maxBytes: 2 * 1024 * 1024 })).rejects.toMatchObject({ found: 'larger than 2 MiB' })
    expect(await readPlainFile(join(root, 'big'), { maxBytes: 3 * 1024 * 1024 })).toHaveLength(3 * 1024 * 1024)
  })
})
