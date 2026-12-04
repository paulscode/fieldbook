// Files whose names say they hold secrets: `.env`, keys, credentials. The panel never offers one by itself (the open
// file, the selection in it), and `@changes` leaves their changes out, naming them: such a file goes to the model
// only when the person chooses it (the @ picker, "Add File to Fieldbook", "Add Selection to Fieldbook").
//
// By the name alone: a secret in a file named otherwise is not found. That is said in the README.

/** Examples and templates of `.env` files, which hold no secrets by convention. */
const ENV_EXAMPLES = /^\.env\.(example|sample|template|dist|defaults)$/i

const SECRET_NAMES = [
  /^\.env$/i,
  /^\.env\..+$/i,
  /\.env$/i,
  /^\.envrc$/i,
  /\.(pem|key|p12|pfx|jks|keystore|asc|gpg|kdbx|ovpn)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /^\.(npmrc|pypirc|netrc|git-credentials|pgpass|htpasswd)$/i,
  /^credentials(\..*)?$/i,
  /^secrets?(\..*)?$/i,
  /^service[-_]?account.*\.json$/i,
  /^token(s)?(\.(txt|json))?$/i,
]

/** The file's name says it may hold secrets. */
export function isSecretName(path: string): boolean {
  const name = path.split(/[\\/]/).pop() ?? path
  if (ENV_EXAMPLES.test(name)) return false
  return SECRET_NAMES.some((pattern) => pattern.test(name))
}
