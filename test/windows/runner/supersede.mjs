// W6 (SEC3): whether a command can replace a file's contents by opening it to be superseded or overwritten
// (NtCreateFile's FILE_SUPERSEDE, which needs only DELETE, and FILE_OVERWRITE), not only by writing to it. A hard link
// the person made into the project names a file that is also outside it: none of these must open it.
//
//   node supersede.mjs <koffi folder> <file>
// Prints one line per attempt, `<disposition> <access>: <NTSTATUS>`, and exits 0 when every attempt was refused,
// 1 when one opened the file (its contents may then be gone), 2 when it could not run.
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { createRequire } from 'node:module'
import process from 'node:process'

const [koffiFolder, file] = process.argv.slice(2)
if (koffiFolder === undefined || file === undefined || process.arch !== 'x64') {
  console.log('usage: node supersede.mjs <koffi folder> <file> (64-bit Node)')
  process.exit(2)
}
const entry = `${koffiFolder}\\index.cjs`
const koffi = createRequire(entry)(entry)
const ntdll = koffi.load('ntdll.dll')
const NtCreateFile = ntdll.func('__stdcall', 'NtCreateFile', 'uint32', ['void *', 'uint32', 'void *', 'void *', 'void *', 'uint32', 'uint32', 'uint32', 'uint32', 'void *', 'uint32'])
const NtClose = ntdll.func('__stdcall', 'NtClose', 'uint32', ['void *'])

const DELETE = 0x10000
const SYNCHRONIZE = 0x100000
const FILE_WRITE_DATA = 0x2
const GENERIC_WRITE = 0x40000000
const FILE_SUPERSEDE = 0
const FILE_OVERWRITE = 4
const FILE_OVERWRITE_IF = 5
const FILE_NON_DIRECTORY_FILE = 0x40
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20
const OBJ_CASE_INSENSITIVE = 0x40

/** NtCreateFile on an absolute path; the handle, if any, closed at once. @returns its NTSTATUS. */
function open(path, access, disposition) {
  const name = `\\??\\${path}`
  const bytes = Buffer.byteLength(name, 'utf16le')
  const attributes = Buffer.alloc(64 + bytes)
  attributes.write(name, 64, 'utf16le')
  const base = koffi.address(attributes)
  attributes.writeUInt16LE(bytes, 48)
  attributes.writeUInt16LE(bytes, 50)
  attributes.writeBigUInt64LE(base + 64n, 56)
  attributes.writeUInt32LE(48, 0)
  attributes.writeBigUInt64LE(base + 48n, 16)
  attributes.writeUInt32LE(OBJ_CASE_INSENSITIVE, 24)
  const out = Buffer.alloc(8)
  const io = Buffer.alloc(16)
  const status = NtCreateFile(out, access >>> 0, attributes, io, null, 0x80, 0x7, disposition, FILE_NON_DIRECTORY_FILE | FILE_SYNCHRONOUS_IO_NONALERT, null, 0) >>> 0
  if (status === 0) NtClose(out.readBigUInt64LE(0))
  return status
}

let opened = false
for (const [label, access, disposition] of [
  ['supersede DELETE', DELETE | SYNCHRONIZE, FILE_SUPERSEDE],
  ['supersede GENERIC_WRITE', GENERIC_WRITE | SYNCHRONIZE, FILE_SUPERSEDE],
  ['overwrite DELETE', DELETE | SYNCHRONIZE, FILE_OVERWRITE],
  ['overwrite FILE_WRITE_DATA', FILE_WRITE_DATA | SYNCHRONIZE, FILE_OVERWRITE],
  ['overwrite-if GENERIC_WRITE', GENERIC_WRITE | SYNCHRONIZE, FILE_OVERWRITE_IF],
]) {
  const status = open(file, access, disposition)
  if (status === 0) opened = true
  console.log(`${label}: 0x${status.toString(16).padStart(8, '0')}${status === 0 ? ' OPENED' : ''}`)
}
process.exit(opened ? 1 : 0)
