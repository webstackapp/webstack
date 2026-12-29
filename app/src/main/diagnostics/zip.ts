// Writes a zip archive with some small text files (APPNOTE.TXT 6.3).
import { crc32, deflateRawSync } from 'node:zlib'

const VERSION = 20
/** The names are UTF-8. */
const FLAGS = 0x0800
const DEFLATE = 8

/** The date and the time of MS-DOS, in local time. */
const dosTime = (d: Date): number =>
  (((d.getFullYear() - 1980) << 25) | ((d.getMonth() + 1) << 21) | (d.getDate() << 16) | (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) >>> 0

export function zip(files: readonly { name: string; text: string }[], date = new Date()): Buffer {
  const parts: Buffer[] = []
  const index: Buffer[] = []
  let offset = 0
  for (const file of files) {
    const name = Buffer.from(file.name)
    const data = Buffer.from(file.text)
    const packed = deflateRawSync(data)
    // The same fields are in the header of the file and in the index.
    const fields = Buffer.alloc(26)
    fields.writeUInt16LE(VERSION, 0)
    fields.writeUInt16LE(FLAGS, 2)
    fields.writeUInt16LE(DEFLATE, 4)
    fields.writeUInt32LE(dosTime(date), 6)
    fields.writeUInt32LE(crc32(data), 10)
    fields.writeUInt32LE(packed.length, 14)
    fields.writeUInt32LE(data.length, 18)
    fields.writeUInt16LE(name.length, 22)
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), fields, name, packed)

    const more = Buffer.alloc(14)
    more.writeUInt32LE(offset, 10)
    index.push(Buffer.from('PK\x01\x02', 'latin1'), Buffer.from([VERSION, 0]), fields, more, name)
    offset += 4 + fields.length + name.length + packed.length
  }
  const size = index.reduce((n, b) => n + b.length, 0)
  const end = Buffer.alloc(18)
  end.writeUInt16LE(files.length, 4)
  end.writeUInt16LE(files.length, 6)
  end.writeUInt32LE(size, 8)
  end.writeUInt32LE(offset, 12)
  return Buffer.concat([...parts, ...index, Buffer.from('PK\x05\x06', 'latin1'), end])
}
