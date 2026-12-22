/** The few parts of a ZIP archive that reading one entry needs (a NuGet package is a ZIP). */
import * as zlib from 'node:zlib';
import { PyError } from './python.ts';

interface Entry {
  name: string;
  method: number;
  crc: number;
  compressed: number;
  offset: number;
}

const END = 0x06054b50;
const CENTRAL = 0x02014b50;
/** Nothing this tool reads from an archive comes near it. */
const MAX_ENTRY = 256 * 1024 * 1024;
const LOCAL = 0x04034b50;
const END_SIZE = 22;
const MAX_COMMENT = 0xffff;

const bad = (message: string): PyError => new PyError('BadZipFile', message);

/** Archives over 4 GB or 65,535 entries (ZIP64) are not read: no package is that big. */
export class Zip {
  private readonly bytes: Buffer;
  private readonly entries: Entry[] = [];

  constructor(bytes: Buffer) {
    this.bytes = bytes;
    let end = bytes.length - END_SIZE;
    const first = Math.max(0, end - MAX_COMMENT);
    while (end >= first && bytes.readUInt32LE(end) !== END) end--;
    if (end < first) throw bad('File is not a zip file');
    const count = bytes.readUInt16LE(end + 10);
    let at = bytes.readUInt32LE(end + 16);
    for (let i = 0; i < count; i++) {
      if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== CENTRAL) throw bad('Bad magic number for central directory');
      const nameEnd = at + 46 + bytes.readUInt16LE(at + 28);
      this.entries.push({
        name: bytes.toString('utf8', at + 46, nameEnd), method: bytes.readUInt16LE(at + 10), crc: bytes.readUInt32LE(at + 16),
        compressed: bytes.readUInt32LE(at + 20), offset: bytes.readUInt32LE(at + 42),
      });
      at = nameEnd + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    }
  }

  get names(): string[] {
    return this.entries.map((e) => e.name);
  }

  read(name: string): Buffer {
    const entry = this.entries.find((e) => e.name === name);
    if (!entry) throw bad(`There is no item named '${name}' in the archive`);
    const { offset, compressed, method, crc } = entry;
    if (offset + 30 > this.bytes.length || this.bytes.readUInt32LE(offset) !== LOCAL) throw bad('Bad magic number for file header');
    const start = offset + 30 + this.bytes.readUInt16LE(offset + 26) + this.bytes.readUInt16LE(offset + 28);
    const data = this.bytes.subarray(start, start + compressed);
    let content: Buffer;
    try {
      if (method !== 0 && method !== 8) throw new Error(`compression method ${method} is not supported`);
      content = method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: MAX_ENTRY });
    } catch (error) {
      throw bad(`cannot read '${name}': ${error instanceof Error ? error.message : String(error)}`);
    }
    if (zlib.crc32(content) !== crc) throw bad(`Bad CRC-32 for file '${name}'`);
    return content;
  }
}
