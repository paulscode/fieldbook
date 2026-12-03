// Deadlines for the steps of the supervisor's checks and starts. A step that does not finish in time is a failed
// check, and says which step it was. The step itself cannot be called back: a read from a file system that does not
// answer holds its thread until it returns. Its outcome, when it comes, is ignored.

/** A step did not finish in time. */
export class DeadlineError extends Error {
  override name = 'DeadlineError'
  /** The step, in words: "the check of dsh's copy of the patch". */
  readonly step: string
  readonly ms: number

  constructor(step: string, ms: number) {
    super(`${step[0]?.toUpperCase() ?? ''}${step.slice(1)} did not finish within ${secondsText(ms)}.`)
    this.step = step
    this.ms = ms
  }
}

/**
 * Run a step, giving it `ms` to finish.
 * @param step - what the step does, in words, for the message: "the check of dsh's copy of the patch".
 * @throws DeadlineError when it has not finished in time; whatever the step throws, when it fails first.
 */
export function withDeadline<T>(step: string, ms: number, task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError(step, ms)), ms)
    let running: Promise<T>
    try {
      running = task()
    } catch (error) {
      clearTimeout(timer)
      reject(error)
      return
    }
    running.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function secondsText(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${(ms / 1000).toFixed(1)} s`
}
