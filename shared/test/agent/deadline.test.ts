import { describe, expect, it } from 'vitest'
import { DeadlineError, withDeadline } from '../../src/agent/deadline.ts'

describe('withDeadline', () => {
  it("gives the step's outcome when it finishes in time", async () => {
    await expect(withDeadline('the check', 1000, () => Promise.resolve(42))).resolves.toBe(42)
    await expect(withDeadline('the check', 1000, () => Promise.reject(new Error('no')))).rejects.toThrow('no')
    await expect(
      withDeadline('the check', 1000, () => {
        throw new Error('at once')
      }),
    ).rejects.toThrow('at once')
  })

  it('fails, naming the step, when the step does not finish in time; what it gives later is ignored', async () => {
    const started = Date.now()
    const error = await withDeadline("the check of dsh's copy of the patch", 100, () => new Promise((resolve) => setTimeout(() => resolve('late'), 400))).catch(
      (thrown: unknown) => thrown,
    )
    expect(Date.now() - started).toBeLessThan(350)
    expect(error).toBeInstanceOf(DeadlineError)
    expect(error).toMatchObject({ step: "the check of dsh's copy of the patch", ms: 100, message: "The check of dsh's copy of the patch did not finish within 0.1 s." })
    expect(new DeadlineError('looking at the home', 10_000).message).toBe('Looking at the home did not finish within 10 s.')
  })
})
