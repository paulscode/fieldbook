// The check of dsh's configuration dump that `fieldbook agent serve` runs before each start of dsh, until the lockdown
// check (shared/src/lockdown.ts, being written on another branch) is merged and takes its place in serve().
//
// It is deliberately small, and no substitute for the lockdown check: dsh's dump can be read; dsh printed no warning
// while composing it (a row the patch names that dsh does not have is one); and the only model provider is Outcrop,
// at the address in config.json.
import { loadConfig, parseDump, PROVIDER_ID } from '@fieldbook/shared'
import type { CheckFinding, CheckResult, FieldbookPaths, VerifyDump } from '@fieldbook/shared'

export function interimVerifyDump(paths: FieldbookPaths): VerifyDump {
  return async (dump: string, stderr: string): Promise<CheckResult> => {
    const findings: CheckFinding[] = []
    if (stderr.trim() !== '') {
      findings.push({ code: 'dump-warnings', message: `DeepSeek Harness warned while reading its configuration: ${stderr.trim().slice(0, 500)}` })
    }
    let rows
    try {
      rows = parseDump(dump)
    } catch (error) {
      return { ok: false, findings: [...findings, { code: 'dump-unreadable', message: (error as Error).message }] }
    }
    const config = await loadConfig(paths.configJson)
    const providerRow = rows.find((row) => row.id === 'llm-pi-ai')
    const providers = record(record(providerRow?.config)['providers'])
    const names = Object.keys(providers)
    if (names.length !== 1 || names[0] !== PROVIDER_ID) {
      findings.push({ code: 'providers', message: `The configuration names the model providers ${names.join(', ') || '(none)'}; Fieldbook allows only ${PROVIDER_ID}.` })
    } else if (config !== undefined && record(providers[PROVIDER_ID])['baseURL'] !== `${config.server.url}/v1`) {
      findings.push({ code: 'server', message: `The configured server is not ${config.server.url}.` })
    }
    return { ok: findings.length === 0, findings }
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
