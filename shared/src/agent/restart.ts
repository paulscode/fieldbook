// When to start dsh again after it stopped unexpectedly, and when to stop trying.

export interface RestartPolicy {
  /** The delay before the first restart. */
  readonly firstDelayMs: number
  /** The delay doubles with each failure in the window, up to this. */
  readonly maxDelayMs: number
  /** This many failures within the window, and the supervisor stops trying. */
  readonly maxFailures: number
  readonly windowMs: number
}

/** 1 s, doubling to 60 s; five failures within ten minutes and no more tries. */
export const DEFAULT_RESTART_POLICY: RestartPolicy = { firstDelayMs: 1000, maxDelayMs: 60_000, maxFailures: 5, windowMs: 10 * 60_000 }

export type RestartDecision =
  | { readonly action: 'restart'; readonly delayMs: number; readonly recentFailures: number }
  | { readonly action: 'give-up'; readonly recentFailures: number }

/**
 * Decide what follows a failure.
 * @param failures - when dsh failed, in milliseconds, the latest one included.
 * @param now - the time now, in the same clock.
 */
export function restartDecision(failures: readonly number[], now: number, policy: RestartPolicy = DEFAULT_RESTART_POLICY): RestartDecision {
  const recentFailures = failures.filter((time) => now - time < policy.windowMs).length
  if (recentFailures >= policy.maxFailures) return { action: 'give-up', recentFailures }
  const delayMs = Math.min(policy.firstDelayMs * 2 ** Math.max(0, recentFailures - 1), policy.maxDelayMs)
  return { action: 'restart', delayMs, recentFailures }
}
