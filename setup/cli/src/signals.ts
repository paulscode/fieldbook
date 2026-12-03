// The signals that stop a command: Ctrl-C (SIGINT), SIGTERM, and SIGHUP when its terminal is closed.

export type StopSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP'

export const STOP_SIGNALS: readonly StopSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

/** Where stop signals come from: the process's own, or a test's stand-in. */
export interface Signals {
  /**
   * Listen for each of the stop signals. While anything listens, a signal no longer ends the process by itself.
   * @returns a function that stops listening.
   */
  on(listener: (signal: StopSignal) => void): () => void
}

/** The process's own signals. */
export const processSignals: Signals = {
  on(listener) {
    const handlers = STOP_SIGNALS.map((signal) => [signal, () => listener(signal)] as const)
    for (const [signal, handler] of handlers) process.on(signal, handler)
    return () => {
      for (const [signal, handler] of handlers) process.off(signal, handler)
    }
  },
}
