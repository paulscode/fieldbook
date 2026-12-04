// Files whose names say they hold secrets: `.env`, keys, credentials. The panel never offers one by itself (the open
// file, the selection in it), and `@changes` leaves their changes out, naming them: such a file goes to the model
// only when the person chooses it (the @ picker, "Add File to Fieldbook", "Add Selection to Fieldbook").
//
// By the name: the file's own, any folder's on its way (`secrets/`, `.kube/`, …), and the real path's (a link named
// innocently that leads to one); and a file with several names (hard links) is never offered by itself either. A secret
// in a file named otherwise is not found. That is said in the README.
import { stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { realPathOf } from '../paths.ts'

/** Examples and templates of `.env` files, which hold no secrets by convention. */
const ENV_EXAMPLES = /^\.?env[._-](example|sample|template|dist|defaults)$/i

const SECRET_NAMES = [
  // .env and its kinds: .env.local, .env-local, .env_production, env.local, prod.env, a backup .env~ or ".env ".
  /^\.env\s*$/i,
  /^\.env[._~-].*$/i,
  /^env\.(local|prod|production|dev|development|staging|test)$/i,
  /\.env\s*$/i,
  /^\.envrc$/i,
  /\.(pem|key|p12|pfx|jks|keystore|asc|gpg|kdbx|ovpn|ppk|p8|tfvars)$/i,
  /\.tfvars\.json$/i,
  /^terraform\.tfstate(\.backup)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /^\.(npmrc|pypirc|netrc|git-credentials|pgpass|htpasswd|my\.cnf|secrets?)$/i,
  /^htpasswd$/i,
  /^credentials(\..*)?$/i,
  /^secrets?(\..*)?$/i,
  /[-_.]secrets?\.(json|ya?ml|toml|ini|txt|env)$/i,
  /^client_secret.*\.json$/i,
  /^firebase-adminsdk.*\.json$/i,
  /^auth\.json$/i,
  /^\.vault-token$/i,
  /\.env\.(bak|old|orig|save|backup|swp)$/i,
  /^service[-_]?account.*\.json$/i,
  /^token(s)?(\.(txt|json))?$/i,
]

/** Folders whose files are secrets, whatever each is called. */
const SECRET_FOLDERS = /^(\.?secrets?|\.kube|\.docker|\.ssh|\.aws|\.gnupg|\.azure|\.gcloud|\.terraform\.d)$/i

/** The name says it may hold secrets: the file's own, or a folder's on its way. */
export function isSecretName(path: string): boolean {
  const parts = path.split(/[\\/]/).filter((part) => part !== '')
  const name = parts.at(-1) ?? path
  if (parts.slice(0, -1).some((part) => SECRET_FOLDERS.test(part))) return true
  if (ENV_EXAMPLES.test(name)) return false
  return SECRET_NAMES.some((pattern) => pattern.test(name))
}

/**
 * Whether the editor's file (or the selection in it) may be offered by itself: not when its name, any folder's on its
 * way, or its real path's name says it may hold secrets, nor when it has other names (hard links), nor when it cannot
 * be looked at.
 */
export async function mayOfferByItself(folder: string, path: string): Promise<boolean> {
  if (isSecretName(path)) return false
  const full = join(folder, path)
  const real = await realPathOf(full)
  if (real === undefined || isSecretName(real) || isSecretName(basename(real))) return false
  try {
    const status = await stat(real)
    return !(status.isFile() && status.nlink > 1)
  } catch {
    // Not there (yet): nothing of it would be read.
    return true
  }
}
