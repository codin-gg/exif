const AI_KEY_RE = /^(parameters|prompt|workflow|comment|description|dream)$/i
const AI_VALUE_RE = /Steps:|ComfyUI|Negative prompt:/i
const AI_XMP_RE = /stable\s*diffusion|stablediffusion|comfyui|midjourney|c2pa|trainedAlgorithmicMedia|automatic1111/i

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

/**
 * Check whether a text chunk key or value matches AI prompt heuristics.
 * @param {string} key
 * @param {string | null} value
 * @returns {boolean}
 */
export function checkAiPrompt (key, value) {
  if (key && AI_KEY_RE.test(key)) return true
  if (value && AI_VALUE_RE.test(value)) return true
  return false
}

/**
 * Check whether bytes start with an expected ASCII/byte prefix at offset.
 * @param {Uint8Array} bytes
 * @param {number[]} prefix
 * @param {number} [offset=0]
 * @returns {boolean}
 */
export function startsWithBytes (bytes, prefix, offset = 0) {
  if (offset + prefix.length > bytes.byteLength) return false
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false
  }
  return true
}

/**
 * Concatenate an array of Uint8Array chunks into a single Uint8Array.
 * @param {Uint8Array[]} parts
 * @returns {Uint8Array}
 */
export function concatBytes (parts) {
  let total = 0
  for (let i = 0; i < parts.length; i++) {
    total += parts[i].byteLength
  }
  const out = new Uint8Array(total)
  let pos = 0
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], pos)
    pos += parts[i].byteLength
  }
  return out
}

/**
 * Assemble a canonical ForensicReport with deterministic, deduplicated leakFlags.
 */
export function buildForensicReport ({
  format,
  byteLength,
  orientation = null,
  hasColorProfile = false,
  segments = [],
  exif = null,
  xmp = null,
  textChunks = [],
  thumbnail = null,
  trailingData = null,
  hasExifLeak = false,
  hasGpsLeak = false,
  hasGhostThumbLeak = false,
  hasXmpLeak = false,
  hasIptcLeak = false
}) {
  const leakFlags = []
  if (hasGpsLeak || Boolean(exif && exif.gps)) leakFlags.push('gps')
  if (hasGhostThumbLeak || thumbnail !== null) leakFlags.push('ghost-thumb')
  const hasAiText = textChunks.some((c) => c.isAiPrompt)
  const hasAiXmp = xmp !== null && AI_XMP_RE.test(xmp)
  if (hasAiText || hasAiXmp) leakFlags.push('ai-prompt')
  if (hasExifLeak) leakFlags.push('exif')
  if (hasXmpLeak || xmp !== null) leakFlags.push('xmp')
  if (hasIptcLeak) leakFlags.push('iptc')
  if (textChunks.length > 0) leakFlags.push('text')
  if (trailingData !== null) leakFlags.push('trailing')

  return {
    format,
    byteLength,
    orientation,
    hasColorProfile,
    hasSensitiveMetadata: leakFlags.length > 0,
    leakFlags,
    segments,
    exif,
    xmp,
    textChunks,
    thumbnail,
    trailingData
  }
}
