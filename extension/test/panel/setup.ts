// Before the tests: the panel's script and page, built once.
import { buildPanel } from './harness.ts'

export default async function setup(): Promise<void> {
  await buildPanel()
}
