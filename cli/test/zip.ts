import * as zlib from 'node:zlib';

/** A zip archive, compressed as NuGet does or not. */
export function zip(files: Record<string, string>, { compress = false } = {}): Buffer {
  const [locals, central]: [Buffer[], Buffer[]] = [[], []];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const [nameBytes, data] = [Buffer.from(name), Buffer.from(text)];
    const stored = compress ? zlib.deflateRawSync(data) : data;
    const header = Buffer.alloc(26); // from the version to the size of the extra field, common to both records
    header.writeUInt16LE(20, 0);
    header.writeUInt16LE(compress ? 8 : 0, 4);
    header.writeUInt32LE(zlib.crc32(data), 10);
    header.writeUInt32LE(stored.length, 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), header, nameBytes, stored]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), header, rest, nameBytes]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
