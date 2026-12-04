// This computer's token, as the server sees it: does the server accept it (`GET /v1/models`), and revoking it
// (`DELETE /v1/outcrop/token`, on servers whose /health lists `self-revoke`). The token goes in the Authorization
// header only, and never into a message.
import type { OutcropHealth } from './health.ts'
import { OutcropError, requestJson, serverOrigin } from './http.ts'
import type { RequestOptions } from './http.ts'
import { isObject, text } from './values.ts'

/** The most the model list may hold for Fieldbook to read it: a few hundred bytes from an Outcrop server. */
const MAX_MODELS_BYTES = 1024 * 1024

/** The most the answer to a token revoking itself may hold: a few bytes from an Outcrop server. */
const MAX_REVOKE_BYTES = 64 * 1024

/** What the server said about the token. */
export interface TokenCheck {
  /** The models the token may use, by ID, as `/v1/models` lists them: the loaded model and the preset's alias. */
  readonly models: readonly string[]
}

/**
 * Ask the server whether it accepts a token: `GET /v1/models` answers 200 for a token it accepts.
 * @throws OutcropError `unauthorized` (401: the server does not know the token, or it was revoked), `forbidden`
 * (403: not from this address), `bad-token`, `http` for any other status, or `unreachable`/`timeout`.
 */
export async function checkToken(serverUrl: string, token: string, options: RequestOptions = {}): Promise<TokenCheck> {
  const origin = serverOrigin(serverUrl)
  sendable(token)
  const { status, body } = await requestJson('GET', new URL('/v1/models', origin), { authorization: `Bearer ${token}` }, options, MAX_MODELS_BYTES, token)
  refused(status, 'The server does not accept this token: it does not know it, or it was revoked. Create a new one in the Outcrop console (Tokens), or use another.')
  if (status !== 200) throw new OutcropError('http', `${origin.host} answered /v1/models with HTTP ${status}.`, status)
  const data = isObject(body) && Array.isArray(body['data']) ? body['data'] : []
  return { models: data.flatMap((model) => (isObject(model) && typeof model['id'] === 'string' ? [model['id']] : [])) }
}

/** Whether a server can revoke a token at the token's own request: its /health lists `self-revoke`. */
export function canRevokeItself(health: OutcropHealth): boolean {
  return health.features?.includes('self-revoke') === true
}

/**
 * Revoke the token with its own request: `DELETE /v1/outcrop/token`. From then on the server refuses it, and its
 * requests still running are stopped.
 * @returns the token's name on the server, when it said.
 * @throws OutcropError `unauthorized` (401: unknown, or revoked already), `forbidden` (403: not from this address),
 * `bad-token`, `http` (404 on a server without self-revoke; any other status), or `unreachable`/`timeout`.
 */
export async function revokeToken(serverUrl: string, token: string, options: RequestOptions = {}): Promise<{ readonly name: string | null }> {
  const origin = serverOrigin(serverUrl)
  sendable(token)
  const { status, body } = await requestJson('DELETE', new URL('/v1/outcrop/token', origin), { authorization: `Bearer ${token}` }, options, MAX_REVOKE_BYTES, token)
  refused(status, 'The server does not accept this token, so it cannot revoke it: it does not know it, or it was revoked already.')
  if (status === 404) throw new OutcropError('http', `${origin.host} cannot revoke a token at the token's own request (it is older than that). Revoke it in the Outcrop console (Tokens).`, status)
  if (status !== 200) throw new OutcropError('http', `${origin.host} answered the request to revoke the token with HTTP ${status}.`, status)
  const answer = isObject(body) ? body : {}
  if (answer['revoked'] !== true) throw new OutcropError('invalid-answer', `${origin.host} did not say that it revoked the token.`)
  return { name: text(answer['name']) }
}

function sendable(token: string): void {
  if (!/^[\x21-\x7E]{1,4096}$/.test(token)) throw new OutcropError('bad-token', 'The token cannot be sent: it is empty, or has a character no token has.')
}

/** A 401 or a 403, in the person's words. */
function refused(status: number, unauthorized: string): void {
  if (status === 401) throw new OutcropError('unauthorized', unauthorized, status)
  if (status === 403) {
    throw new OutcropError(
      'forbidden',
      'The server refused this token from this address. A token can be limited to some addresses or ports; ask the server for one that this computer may use.',
      status,
    )
  }
}
