// Pure-memory Windows PE32 / PE32+ validator and Export Directory inspector.
// Used to identify the CodeAgent request-signer DLL by its exported C ABI symbols
// (snapengine_signer_create + snapengine_signer_sign_request) even if a future
// CodeAgent release renames the DLL or moves it into a different subdirectory.

const REQUIRED_SIGNER_EXPORTS = Object.freeze([
  'snapengine_signer_create',
  'snapengine_signer_sign_request',
]);

/**
 * Checks that `buf` is a complete Windows PE binary whose declared sections
 * all lie within the buffer length (guards against half-extracted files).
 */
export function isWholePeBinary(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 0x100) return false;
    if (buf[0] !== 0x4d || buf[1] !== 0x5a) return false; // 'MZ'
    const pe = buf.readUInt32LE(0x3c);
    if (pe < 0x40 || pe + 24 > buf.length) return false;
    if (buf.toString('latin1', pe, pe + 4) !== 'PE\0\0') return false;
    const sectionCount = buf.readUInt16LE(pe + 6);
    const optHeaderSize = buf.readUInt16LE(pe + 20);
    const sectionTable = pe + 24 + optHeaderSize;
    if (sectionCount <= 0 || sectionCount > 96 || sectionTable + sectionCount * 40 > buf.length) return false;
    let maxEnd = 0;
    for (let i = 0; i < sectionCount; i += 1) {
      const rawSize = buf.readUInt32LE(sectionTable + i * 40 + 16);
      const rawPtr = buf.readUInt32LE(sectionTable + i * 40 + 20);
      if (rawSize > 0) maxEnd = Math.max(maxEnd, rawPtr + rawSize);
    }
    return maxEnd <= buf.length;
  } catch {
    return false;
  }
}

function rvaToOffset(rva, sections, fileLen) {
  if (!Number.isInteger(rva) || rva <= 0) return -1;
  for (const s of sections) {
    const span = Math.max(s.virtualSize, s.rawSize);
    if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
      const delta = rva - s.virtualAddress;
      if (delta >= s.rawSize) return -1;
      const off = s.rawPtr + delta;
      return off >= 0 && off < fileLen ? off : -1;
    }
  }
  return -1;
}

function readAsciiZ(buf, offset, maxLen = 256) {
  if (offset < 0 || offset >= buf.length) return '';
  const limit = Math.min(buf.length, offset + maxLen);
  let end = offset;
  while (end < limit && buf[end] !== 0) {
    if (buf[end] < 0x20 || buf[end] > 0x7e) return '';
    end += 1;
  }
  return end > offset && end < limit ? buf.toString('latin1', offset, end) : '';
}

/**
 * Reads exported symbol names from a Windows PE32 / PE32+ image buffer.
 * Returns an empty array on any malformed or truncated structure.
 */
export function readPeExportNames(buf, { maxNames = 4096 } = {}) {
  try {
    if (!isWholePeBinary(buf)) return [];
    const pe = buf.readUInt32LE(0x3c);
    const sectionCount = buf.readUInt16LE(pe + 6);
    const optHeaderSize = buf.readUInt16LE(pe + 20);
    const optStart = pe + 24;
    if (optHeaderSize < 96 || optStart + optHeaderSize > buf.length) return [];
    const magic = buf.readUInt16LE(optStart);
    // 0x10b = PE32 (data dir at +96), 0x20b = PE32+ x64 (data dir at +112)
    const ddOffset = magic === 0x20b ? optStart + 112 : magic === 0x10b ? optStart + 96 : -1;
    if (ddOffset < 0 || ddOffset + 8 > optStart + optHeaderSize) return [];
    const rvaCount = buf.readUInt32LE(ddOffset - 4);
    if (rvaCount < 1) return [];
    const exportRva = buf.readUInt32LE(ddOffset);
    const exportSize = buf.readUInt32LE(ddOffset + 4);
    if (exportRva === 0 || exportSize < 40) return [];

    const sectionTable = optStart + optHeaderSize;
    const sections = [];
    for (let i = 0; i < sectionCount; i += 1) {
      const base = sectionTable + i * 40;
      sections.push({
        virtualSize: buf.readUInt32LE(base + 8),
        virtualAddress: buf.readUInt32LE(base + 12),
        rawSize: buf.readUInt32LE(base + 16),
        rawPtr: buf.readUInt32LE(base + 20),
      });
    }

    const dirOff = rvaToOffset(exportRva, sections, buf.length);
    if (dirOff < 0 || dirOff + 40 > buf.length) return [];
    const numberOfNames = buf.readUInt32LE(dirOff + 24);
    const namesRva = buf.readUInt32LE(dirOff + 32);
    if (numberOfNames === 0 || numberOfNames > maxNames || namesRva === 0) return [];
    const namesOff = rvaToOffset(namesRva, sections, buf.length);
    if (namesOff < 0 || namesOff + numberOfNames * 4 > buf.length) return [];

    const names = [];
    for (let i = 0; i < numberOfNames; i += 1) {
      const nameRva = buf.readUInt32LE(namesOff + i * 4);
      const nameOff = rvaToOffset(nameRva, sections, buf.length);
      const name = readAsciiZ(buf, nameOff);
      if (name) names.push(name);
    }
    return names;
  } catch {
    return [];
  }
}

export function isPe64Amd64(buf) {
  try {
    if (!isWholePeBinary(buf)) return false;
    const pe = buf.readUInt32LE(0x3c);
    const machine = buf.readUInt16LE(pe + 4);
    const optStart = pe + 24;
    if (optStart + 2 > buf.length) return false;
    const magic = buf.readUInt16LE(optStart);
    return machine === 0x8664 && magic === 0x20b;
  } catch {
    return false;
  }
}

export function hasSnapSignerExports(buf) {
  if (!isPe64Amd64(buf)) return false;
  const names = new Set(readPeExportNames(buf));
  return REQUIRED_SIGNER_EXPORTS.every(sym => names.has(sym));
}

export { REQUIRED_SIGNER_EXPORTS };
