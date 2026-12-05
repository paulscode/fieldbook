// The modes of a zip's entries made 644, or 755 where any execute bit is set (scripts/release-artifacts.mjs).
import { Buffer } from 'node:buffer'

/**
 * The modes in the .vsix as 644, or 755 where any execute bit is set: vsce takes each file's mode as the checkout and
 * the umask left it (and 664 for the files it makes itself), and the checkout is not this script's to change. A zip
 * keeps a file's mode only in its central directory's external attributes, a fixed field, so it is written in place.
 */
export function normaliseZipModes(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error('not a zip: no end of central directory')
  const entries = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  for (let i = 0; i < entries; i++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error(`not a zip: entry ${i} of the central directory`)
    // Made by Unix (the high byte of "version made by" is 3): the high 16 bits of the attributes are st_mode.
    if (zip[at + 5] === 3) {
      const mode = zip.readUInt32LE(at + 38) >>> 16
      const normal = (mode & 0o170000) | (mode & 0o111 ? 0o755 : 0o644)
      zip.writeUInt32LE(((normal << 16) | (zip.readUInt32LE(at + 38) & 0xffff)) >>> 0, at + 38)
    }
    at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }
  return zip
}
