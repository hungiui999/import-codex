'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const { readZipEntries } = require('../zip-reader');

// ---------------------------------------------------------------------------
// Helpers to build minimal valid ZIP buffers in memory (STORE and DEFLATE).
// We construct proper Local File Header + Central Directory + EOCD records.
// ---------------------------------------------------------------------------

function buildZip(entries) {
  // entries: [{ name: string, data: Buffer, method: 0|8 }]
  const localHeaders = [];
  const centralHeaders = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, 'utf8');
    const uncompressed = e.data;
    let compressed;
    const method = e.method || 0; // 0=STORE, 8=DEFLATE
    if (method === 8) {
      compressed = zlib.deflateRawSync(uncompressed);
    } else {
      compressed = uncompressed;
    }

    // Local File Header (30 + nameLen + extraLen + compressedLen)
    const lfh = Buffer.alloc(30 + nameBytes.length);
    lfh.writeUInt32LE(0x04034b50, 0);  // signature
    lfh.writeUInt16LE(20, 4);           // version needed
    lfh.writeUInt16LE(0, 6);            // flags
    lfh.writeUInt16LE(method, 8);       // compression method
    lfh.writeUInt16LE(0, 10);           // mod time
    lfh.writeUInt16LE(0, 12);           // mod date
    lfh.writeUInt32LE(0, 14);           // crc32 (we skip validation)
    lfh.writeUInt32LE(compressed.length, 18); // compressed size
    lfh.writeUInt32LE(uncompressed.length, 22); // uncompressed size
    lfh.writeUInt16LE(nameBytes.length, 26);    // filename length
    lfh.writeUInt16LE(0, 28);           // extra length
    nameBytes.copy(lfh, 30);

    const localOffset = offset;
    localHeaders.push(Buffer.concat([lfh, compressed]));
    offset += lfh.length + compressed.length;

    // Central File Header (46 + nameLen)
    const cfh = Buffer.alloc(46 + nameBytes.length);
    cfh.writeUInt32LE(0x02014b50, 0);  // signature
    cfh.writeUInt16LE(20, 4);           // version made by
    cfh.writeUInt16LE(20, 6);           // version needed
    cfh.writeUInt16LE(0, 8);            // flags
    cfh.writeUInt16LE(method, 10);      // compression method
    cfh.writeUInt16LE(0, 12);           // mod time
    cfh.writeUInt16LE(0, 14);           // mod date
    cfh.writeUInt32LE(0, 16);           // crc32
    cfh.writeUInt32LE(compressed.length, 20); // compressed size
    cfh.writeUInt32LE(uncompressed.length, 24); // uncompressed size
    cfh.writeUInt16LE(nameBytes.length, 28);    // filename length
    cfh.writeUInt16LE(0, 30);           // extra length
    cfh.writeUInt16LE(0, 32);           // comment length
    cfh.writeUInt16LE(0, 34);           // disk start
    cfh.writeUInt16LE(0, 36);           // internal attrs
    cfh.writeUInt32LE(0, 38);           // external attrs
    cfh.writeUInt32LE(localOffset, 42); // local header offset
    nameBytes.copy(cfh, 46);

    centralHeaders.push(cfh);
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(centralHeaders);
  const cdSize = cdBuf.length;

  // End of Central Directory Record (22 bytes)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);   // signature
  eocd.writeUInt16LE(0, 4);             // disk number
  eocd.writeUInt16LE(0, 6);             // disk with CD
  eocd.writeUInt16LE(entries.length, 8);  // total entries on disk
  eocd.writeUInt16LE(entries.length, 10); // total entries
  eocd.writeUInt32LE(cdSize, 12);        // CD size
  eocd.writeUInt32LE(cdOffset, 16);      // CD offset
  eocd.writeUInt16LE(0, 20);             // comment length

  return Buffer.concat([...localHeaders, cdBuf, eocd]);
}

describe('readZipEntries', () => {
  it('reads a single STORE entry', () => {
    const content = '{"hello":"world"}';
    const zip = buildZip([
      { name: 'data.json', data: Buffer.from(content), method: 0 },
    ]);
    const entries = readZipEntries(zip);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, 'data.json');
    assert.strictEqual(entries[0].text, content);
    assert.strictEqual(entries[0].sizeUncompressed, Buffer.byteLength(content));
  });

  it('reads a single DEFLATE entry', () => {
    const content = '{"compressed":"value","repeated":"aaaaaaaaaaaaaaaa"}';
    const zip = buildZip([
      { name: 'test.json', data: Buffer.from(content), method: 8 },
    ]);
    const entries = readZipEntries(zip);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, 'test.json');
    assert.strictEqual(entries[0].text, content);
  });

  it('reads multiple entries and filters by .json', () => {
    const json1 = '{"a":1}';
    const json2 = '{"b":2}';
    const txt = 'not json';
    const zip = buildZip([
      { name: 'a.json', data: Buffer.from(json1), method: 0 },
      { name: 'readme.txt', data: Buffer.from(txt), method: 0 },
      { name: 'sub/b.json', data: Buffer.from(json2), method: 0 },
    ]);
    const entries = readZipEntries(zip);
    assert.strictEqual(entries.length, 2);
    assert.strictEqual(entries[0].name, 'a.json');
    assert.strictEqual(entries[0].text, json1);
    assert.strictEqual(entries[1].name, 'sub/b.json');
    assert.strictEqual(entries[1].text, json2);
  });

  it('accepts a custom filter function', () => {
    const zip = buildZip([
      { name: 'a.json', data: Buffer.from('{}'), method: 0 },
      { name: 'b.txt', data: Buffer.from('hi'), method: 0 },
    ]);
    const entries = readZipEntries(zip, { filter: (n) => n.endsWith('.txt') });
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, 'b.txt');
  });

  it('normalises backslash entry names to forward slash', () => {
    const zip = buildZip([
      { name: 'folder\\sub\\file.json', data: Buffer.from('{}'), method: 0 },
    ]);
    const entries = readZipEntries(zip);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, 'folder/sub/file.json');
  });

  it('skips directory entries', () => {
    const zip = buildZip([
      { name: 'dir/', data: Buffer.alloc(0), method: 0 },
      { name: 'dir/file.json', data: Buffer.from('{}'), method: 0 },
    ]);
    const entries = readZipEntries(zip);
    assert.strictEqual(entries.length, 1);
    assert.strictEqual(entries[0].name, 'dir/file.json');
  });

  it('throws on non-Buffer input', () => {
    assert.throws(() => readZipEntries('not a buffer'), /expected Buffer/);
  });

  it('throws on too-small buffer', () => {
    assert.throws(() => readZipEntries(Buffer.alloc(10)), /quá nhỏ/);
  });

  it('throws on non-ZIP data', () => {
    assert.throws(
      () => readZipEntries(Buffer.alloc(100)),
      /EOCD/
    );
  });

  it('returns empty array when no entries match the filter', () => {
    const zip = buildZip([
      { name: 'readme.txt', data: Buffer.from('hi'), method: 0 },
    ]);
    const entries = readZipEntries(zip);
    assert.strictEqual(entries.length, 0);
  });
});
