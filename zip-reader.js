'use strict';

/*
 * Minimal ZIP reader (no npm dependencies).
 *
 * Parses the End-of-Central-Directory record, walks the central directory,
 * and extracts each entry by reading its local file header and inflating
 * (or copying, if STORE) the raw bytes.
 *
 * Supports the common case (deflate / store, ZIP64 not needed). Throws on
 * encrypted or unsupported compression methods, and on ZIP64 archives
 * (where central-directory offsets are stored in a separate locator).
 *
 * Public API:
 *   readZipEntries(buffer, { filter }) -> Array<{ name, text, sizeUncompressed }>
 *
 * Only entries whose name matches `filter` (regex or function) are decoded.
 * Default filter accepts *.json files. Filenames are matched after
 * normalising backslashes to forward slashes (Compress-Archive on Windows
 * sometimes emits backslashes).
 */

const zlib = require('zlib');

const SIG_LFH = 0x04034b50; // local file header
const SIG_CFH = 0x02014b50; // central file header
const SIG_EOCD = 0x06054b50; // end of central directory
const SIG_ZIP64_EOCD_LOC = 0x07064b50; // ZIP64 EOCD locator

// Sentinel values that indicate a ZIP64 record carries the real value.
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

// Safety limit: refuse to inflate any single entry beyond 200 MiB, and cap
// total inflated output across all entries at 512 MiB. This defends against
// zip bombs (e.g. a 1 KB deflate stream that expands to 4 GB).
const MAX_ENTRY_SIZE = 200 * 1024 * 1024;
const MAX_TOTAL_INFLATED = 512 * 1024 * 1024;

function findEOCD(buf) {
  // EOCD is at most 22 bytes + comment ≤ 65535 → search the last 65557 bytes.
  const min = Math.max(0, buf.length - (22 + 0xffff));
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

function looksLikeZip64(buf, eocdOff) {
  if (eocdOff < 20) return false;
  // The ZIP64 End-of-Central-Directory Locator sits 20 bytes before the
  // EOCD, with its own signature.
  return buf.readUInt32LE(eocdOff - 20) === SIG_ZIP64_EOCD_LOC;
}

function readZipEntries(buf, opts = {}) {
  const filter = opts.filter || /\.json$/i;
  const matches =
    typeof filter === 'function'
      ? filter
      : (name) => filter.test(name);

  if (!Buffer.isBuffer(buf)) {
    throw new Error('readZipEntries: expected Buffer');
  }
  if (buf.length < 22) throw new Error('Tệp ZIP quá nhỏ');

  const eocdOff = findEOCD(buf);
  if (eocdOff < 0) throw new Error('Không tìm thấy EOCD — file có phải ZIP không?');

  const totalEntries = buf.readUInt16LE(eocdOff + 10);
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOffset = buf.readUInt32LE(eocdOff + 16);

  // ZIP64 detection: any sentinel field, or presence of the ZIP64 locator
  // immediately before the EOCD.
  if (
    totalEntries === U16_MAX ||
    cdSize === U32_MAX ||
    cdOffset === U32_MAX ||
    looksLikeZip64(buf, eocdOff)
  ) {
    throw new Error(
      'ZIP64 không được hỗ trợ (>4GB hoặc >65535 entry). Hãy giải nén thủ công và truyền các file JSON trực tiếp.'
    );
  }

  if (cdOffset + cdSize > buf.length) {
    throw new Error('Central directory ngoài phạm vi buffer');
  }

  const out = [];
  let totalInflated = 0;
  let p = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (p + 46 > buf.length) throw new Error('Central directory bị cắt cụt');
    if (buf.readUInt32LE(p) !== SIG_CFH) {
      throw new Error('Sai chữ ký central file header');
    }
    const compressionMethod = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const fileNameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lhOffset = buf.readUInt32LE(p + 42);
    const rawName = buf.slice(p + 46, p + 46 + fileNameLen).toString('utf8');
    p += 46 + fileNameLen + extraLen + commentLen;

    // Compress-Archive on Windows occasionally emits backslashes inside
    // entry names; normalise so callers see canonical forward-slash paths.
    const name = rawName.replace(/\\/g, '/');

    // Skip directory entries.
    if (name.endsWith('/')) continue;
    // Zip-slip protection: reject entry names that escape the extraction root.
    if (name.includes('../') || name.startsWith('/') || name.startsWith('\\')) {
      throw new Error(`Entry "${name}" chứa đường dẫn traversal — có thể là tệp ZIP độc hại`);
    }
    if (
      compressedSize === U32_MAX ||
      uncompressedSize === U32_MAX ||
      lhOffset === U32_MAX
    ) {
      throw new Error(
        `ZIP64 không được hỗ trợ (entry "${name}" có kích thước >4GB).`
      );
    }
    if (!matches(name)) continue;

    if (lhOffset + 30 > buf.length) {
      throw new Error('Local header ngoài phạm vi buffer');
    }
    if (buf.readUInt32LE(lhOffset) !== SIG_LFH) {
      throw new Error(`Sai chữ ký local header tại entry "${name}"`);
    }
    const lhFlags = buf.readUInt16LE(lhOffset + 6);
    if (lhFlags & 0x0001) {
      throw new Error(`Entry "${name}" được mã hoá — không hỗ trợ`);
    }
    const lhFileNameLen = buf.readUInt16LE(lhOffset + 26);
    const lhExtraLen = buf.readUInt16LE(lhOffset + 28);
    const dataStart = lhOffset + 30 + lhFileNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Dữ liệu entry "${name}" bị cắt cụt`);
    }
    const compressed = buf.slice(dataStart, dataEnd);

    if (uncompressedSize > MAX_ENTRY_SIZE) {
      throw new Error(
        `Entry "${name}" kích thước giải nén (${uncompressedSize} bytes) vượt quá giới hạn an toàn (${MAX_ENTRY_SIZE} bytes)`
      );
    }

    let raw;
    if (compressionMethod === 0) {
      raw = compressed;
    } else if (compressionMethod === 8) {
      raw = zlib.inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_SIZE });
    } else {
      throw new Error(
        `Entry "${name}" dùng compression method ${compressionMethod} (không hỗ trợ — chỉ hỗ trợ STORE và DEFLATE)`
      );
    }

    if (raw.length > MAX_ENTRY_SIZE) {
      throw new Error(
        `Entry "${name}" giải nén vượt quá ${MAX_ENTRY_SIZE} bytes — có thể là zip bomb`
      );
    }

    totalInflated += raw.length;
    if (totalInflated > MAX_TOTAL_INFLATED) {
      throw new Error(
        `Tổng kích thước giải nén vượt quá ${MAX_TOTAL_INFLATED} bytes — có thể là zip bomb`
      );
    }

    out.push({
      name,
      text: raw.toString('utf8'),
      sizeUncompressed: raw.length,
    });
  }

  return out;
}

module.exports = { readZipEntries };
