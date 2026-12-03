import { describe, expect, it } from 'vitest'
import { InstallError } from '../../src/agent/install.ts'
import { NotSetUp, prepareFailure } from '../../src/agent/prepare-failure.ts'
import { ConfigError } from '../../src/config.ts'

function fsError(code: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: something, open '${path}'`), { code, path })
}

describe('a failure to prepare the start of dsh', () => {
  it('says "not set up" only when Fieldbook is not set up', () => {
    expect(prepareFailure(new NotSetUp('Fieldbook is not set up: x does not exist. Run fieldbook setup.'))).toEqual({
      headline: 'Fieldbook is not set up: x does not exist. Run fieldbook setup.',
      finding: { code: 'not-set-up', message: 'Fieldbook is not set up: x does not exist. Run fieldbook setup.' },
    })
  })

  it('says the disk is full, or the quota used up', () => {
    expect(prepareFailure(fsError('ENOSPC', '/home/you/.config/fieldbook/dsh.patch.yml'))).toEqual({
      headline: 'Fieldbook could not start the agent: the disk is full.',
      finding: {
        code: 'disk-full',
        message: 'Fieldbook could not write its files (/home/you/.config/fieldbook/dsh.patch.yml): there is no space left on the disk. Free some space, then start the agent again.',
      },
    })
    expect(prepareFailure(fsError('EDQUOT', '/x')).finding).toMatchObject({ code: 'disk-full', message: expect.stringContaining('your disk quota is used up') })
  })

  it('says which file it may not read or write, a read-only file system included', () => {
    expect(prepareFailure(fsError('EACCES', '/home/you/.config/fieldbook/dsh.patch.yml'))).toEqual({
      headline: 'Fieldbook could not start the agent: it may not read or write one of its own files.',
      finding: {
        code: 'no-permission',
        message:
          "Fieldbook may not read or write /home/you/.config/fieldbook/dsh.patch.yml (EACCES). Fieldbook's folders must be yours and writable by you: check their owner and permissions, then start the agent again.",
      },
    })
    expect(prepareFailure(fsError('EPERM', '/x')).finding.code).toBe('no-permission')
    expect(prepareFailure(fsError('EROFS', '/x')).finding.message).toContain('/x: the file system is read-only (EROFS)')
  })

  it('says the setup files are damaged: install.json, config.json, or the install they name', () => {
    expect(prepareFailure(new InstallError('/x/install.json is not JSON. Run fieldbook setup again.'))).toEqual({
      headline: 'Fieldbook could not start the agent: its setup files are damaged.',
      finding: { code: 'setup-damaged', message: '/x/install.json is not JSON. Run fieldbook setup again.' },
    })
    const config = prepareFailure(new ConfigError([{ field: '', message: 'It is not JSON.' }], '/x/config.json'))
    expect(config.finding.code).toBe('setup-damaged')
    expect(config.finding.message).toMatch(/setup/)
  })

  it('says what else went wrong as it is, secrets hidden', () => {
    expect(prepareFailure(new Error('odd: lls_TESTTEST_abc'))).toEqual({
      headline: 'Fieldbook could not prepare the start of the agent: odd: <hidden>',
      finding: { code: 'prepare-failed', message: 'Fieldbook could not prepare the start of the agent: odd: <hidden>' },
    })
  })
})
