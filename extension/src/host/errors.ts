// What went wrong, in the person's words (PLAN §4.12): each message says what happened, and what to do next.
//
// dsh reports a failed model request with a code of its own and, where there was one, the server's HTTP status
// (dsh-llm's LlmFailure). Those are turned into sentences here; the panel adds the buttons.

/** A failed request to the server, as dsh recorded it. */
export interface Failure {
  readonly code: string | undefined
  readonly message: string | undefined
  readonly status: number | undefined
}

/** A failure in plain words. Unknown failures keep dsh's own message, which is the best there is. */
export function describeFailure(failure: Failure): string {
  const { code, status } = failure
  if (status === 401 || code === 'AUTH' || code === 'INVALID_CREDENTIAL' || code === 'MISSING_CREDENTIAL') {
    return "The server no longer accepts this computer's token. It may have been revoked."
  }
  if (status === 403) {
    return "The server refused this computer's token from this address. A token can be limited to one network; if this computer has moved, connect it again."
  }
  if (status === 429 || code === 'RATE_LIMIT') {
    return "The server allows this computer only so many requests at once, and they are all running. This turn stopped; send it again when one has finished."
  }
  if (status === 503 && /switch|preset|hold/i.test(failure.message ?? '')) {
    return 'The server was switching presets for longer than Fieldbook waits. Your message is kept: send it again.'
  }
  switch (code) {
    case 'TRANSPORT':
    case 'TIMEOUT':
    case 'STREAM_CLOSED':
      return "The server didn't answer, and Fieldbook stopped trying. Your message is kept: send it again when the server is back."
    case 'CONTEXT_WINDOW_EXCEEDED':
      return "This session no longer fits in the model's window. Starting fresh will work."
    case 'MODEL_SWITCH_COMPACTION_FAILED':
      return 'The server could not summarise this long session. Starting fresh from here will work.'
    case 'EMPTY_RESPONSE':
      return 'The model answered with nothing. Send the message again.'
    case 'SERVER':
      return `The server answered with an error${status === undefined ? '' : ` (HTTP ${status})`}. Send the message again; if it keeps happening, run Fieldbook: Run Doctor.`
    default: {
      const said = (failure.message ?? '').trim()
      return said === '' ? `The turn ended with an error${code === undefined ? '' : ` (${code})`}.` : said
    }
  }
}

/**
 * Whether sending the message again can help: the server was busy (its limit for this computer, a preset switch),
 * did not answer, or answered with nothing or an error of its own.
 */
export function canSendAgain(failure: Failure): boolean {
  const { code, status } = failure
  if (status === 401 || status === 403) return false
  if (status === 429 || code === 'RATE_LIMIT' || status === 503) return true
  return code === 'TRANSPORT' || code === 'TIMEOUT' || code === 'STREAM_CLOSED' || code === 'EMPTY_RESPONSE' || code === 'SERVER'
}

/** Whether a failure means the token was refused, so that the panel offers to connect again. */
export function isTokenRefused(failure: Failure): boolean {
  return failure.status === 401 || failure.status === 403 || failure.code === 'AUTH'
}
