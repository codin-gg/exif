/**
 * Normalize Uint8Array | ArrayBuffer (or view) into a Uint8Array without copying when possible.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | unknown} input
 * @returns {Uint8Array}
 */
export function toBytes (input) {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  }
  return new Uint8Array(0)
}

/**
 * Detect image container format from magic bytes.
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {'jpeg' | 'png' | 'webp' | 'unknown'}
 */
export function detectFormat (input) {
  const bytes = toBytes(input)
  const len = bytes.byteLength

  if (
    len >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4E &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0D &&
    bytes[5] === 0x0A &&
    bytes[6] === 0x1A &&
    bytes[7] === 0x0A
  ) {
    return 'png'
  }

  if (
    len >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp'
  }

  if (len >= 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
    return 'jpeg'
  }

  return 'unknown'
}
