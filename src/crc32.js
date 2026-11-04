const CRC_TABLE = new Uint32Array(256)

for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
  }
  CRC_TABLE[i] = c >>> 0
}

/**
 * Compute unsigned IEEE 802.3 CRC32 (polynomial 0xEDB88320).
 * @param {Uint8Array | ArrayBuffer} bytes
 * @returns {number}
 */
export function crc32 (bytes) {
  let data
  if (bytes instanceof Uint8Array) {
    data = bytes
  } else if (bytes instanceof ArrayBuffer) {
    data = new Uint8Array(bytes)
  } else if (ArrayBuffer.isView(bytes)) {
    data = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  } else {
    data = new Uint8Array(0)
  }

  let crc = 0xFFFFFFFF
  for (let i = 0; i < data.byteLength; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xFF] ^ (crc >>> 8)
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}
