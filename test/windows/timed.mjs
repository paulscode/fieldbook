// A program run as it is, its output passed through unchanged, and each line of it also written to a file with the
// seconds since it began: how long each part of setup or uninstall took (test/windows/run.ps1's Step -Timed).
//
//   node test\windows\timed.mjs TIMES PROGRAM [ARGUMENT...]
//
// A .cmd (fieldbook.cmd) is run through cmd.exe, as Start-Process runs one (Node starts none itself); its arguments
// must then hold nothing cmd.exe acts on. It ends with the program's exit code once the program has ended, without
// waiting for what the program started and left running (which may hold its output open).
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import process from 'node:process'
import { setTimeout } from 'node:timers'

const [times, program, ...args] = process.argv.slice(2)
if (times === undefined || program === undefined) {
  process.stderr.write('usage: node test/windows/timed.mjs TIMES PROGRAM [ARGUMENT...]\n')
  process.exit(2)
}
const began = Date.now()
const out = createWriteStream(times)
const at = () => ((Date.now() - began) / 1000).toFixed(1)

let child
if (/\.(cmd|bat)$/i.test(program)) {
  const words = [program, ...args]
  if (words.some((word) => /["%^&|<>]/.test(word))) {
    process.stderr.write('timed.mjs: an argument holds a character cmd.exe acts on\n')
    process.exit(2)
  }
  const line = words.map((word) => (/\s/.test(word) ? `"${word}"` : word)).join(' ')
  child = spawn(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { stdio: ['inherit', 'pipe', 'pipe'], windowsVerbatimArguments: true, windowsHide: true })
} else {
  child = spawn(program, args, { stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true })
}

const pending = { out: '', err: '' }
const take = (name, to) => (chunk) => {
  to.write(chunk)
  pending[name] += chunk.toString('utf8')
  const lines = pending[name].split('\n')
  pending[name] = lines.pop() ?? ''
  for (const line of lines) out.write(`${at()} s  ${line.replace(/\r$/, '')}\n`)
}
child.stdout.on('data', take('out', process.stdout))
child.stderr.on('data', take('err', process.stderr))
child.once('error', (error) => {
  process.stderr.write(`timed.mjs: ${program} could not be started: ${error.message}\n`)
  out.end(() => process.exit(127))
})
child.once('exit', (code, signal) => {
  // What is still in the pipes, then the end, without waiting for a process the program left holding them.
  setTimeout(() => {
    for (const name of ['out', 'err']) if (pending[name] !== '') out.write(`${at()} s  ${pending[name]}\n`)
    out.write(`${at()} s  (ended: ${signal === null ? `exit code ${String(code)}` : `signal ${signal}`})\n`)
    out.end(() => process.exit(code ?? 1))
  }, 500)
})
