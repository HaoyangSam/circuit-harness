import { readFileSync, writeFileSync } from "node:fs";

/**
 * 最小 ZIP 写入器（store 模式，不压缩）。
 * 只为了把「原理图 + PCB」打成一个包：立创EDA 官方说明，
 * 原理图与 PCB 一起压缩导入时会自动关联封装，单独导原理图才需要手工绑。
 */

function crc32(buf: Buffer): number {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

interface Entry {
  name: string;
  data: Buffer;
  crc: number;
  offset: number;
}

export function writeZip(zipPath: string, files: Array<{ name: string; path: string }>): string[] {
  return writeZipEntries(
    zipPath,
    files.map((f) => ({ name: f.name, data: readFileSync(f.path) })),
  );
}

/** 直接写内存里的条目（.epru 发射器用：工程文件内容在内存里拼出来） */
export function writeZipEntries(zipPath: string, files: Array<{ name: string; data: Buffer }>): string[] {
  const entries: Entry[] = [];
  const chunks: Buffer[] = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = 0x0021; // 1980-01-01

  for (const f of files) {
    const data = f.data;
    const nameBuf = Buffer.from(f.name, "utf8");
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(0, 8); // store
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, data);
    entries.push({ name: f.name, data, crc, offset });
    offset += local.length + nameBuf.length + data.length;
  }

  const centralStart = offset;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(20, 6);
    h.writeUInt16LE(0x0800, 8);
    h.writeUInt16LE(0, 10);
    h.writeUInt16LE(DOS_TIME, 12);
    h.writeUInt16LE(DOS_DATE, 14);
    h.writeUInt32LE(e.crc, 16);
    h.writeUInt32LE(e.data.length, 20);
    h.writeUInt32LE(e.data.length, 24);
    h.writeUInt16LE(nameBuf.length, 28);
    h.writeUInt16LE(0, 30);
    h.writeUInt16LE(0, 32);
    h.writeUInt16LE(0, 34);
    h.writeUInt16LE(0, 36);
    h.writeUInt32LE(0, 38);
    h.writeUInt32LE(e.offset, 42);
    chunks.push(h, nameBuf);
    offset += h.length + nameBuf.length;
  }

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(offset - centralStart, 12);
  eocd.writeUInt32LE(centralStart, 16);
  eocd.writeUInt16LE(0, 20);
  chunks.push(eocd);

  writeFileSync(zipPath, Buffer.concat(chunks));
  return entries.map((e) => e.name);
}
