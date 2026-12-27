import {
  toBytes,
  startsWithBytes,
  detectJumbfC2pa,
  concatBytes,
  buildForensicReport
} from './detect.js'
import { parseTiff, buildOrientationTiff } from './tiff.js'

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })
const SIG_EXIF = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] // "Exif\0\0"

export const WEBP_SAFE_CHUNKS = new Set([
  'VP8X',
  'VP8 ',
  'VP8L',
  'ALPH',
  'ANIM',
  'ANMF'
])

const WEBP_SUMMARIES = new Map([
  ['VP8X', 'Extended WebP features & canvas header'],
  ['VP8 ', 'Lossy VP8 bitstream'],
  ['VP8L', 'Lossless VP8L bitstream'],
  ['ALPH', 'Alpha channel bitstream'],
  ['ANIM', 'Animation global parameters'],
  ['ANMF', 'Animation frame'],
  ['ICCP', 'Embedded ICC color profile'],
  ['EXIF', 'EXIF TIFF metadata chunk'],
  ['XMP ', 'Adobe XMP metadata chunk'],
  ['XMP\0', 'Non-standard NUL-suffixed XMP chunk']
])

function readAscii4 (bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  )
}

function decodeTrimmedUtf8 (bytes) {
  let end = bytes.byteLength
  while (end > 0 && bytes[end - 1] === 0) end--
  return UTF8_DECODER.decode(bytes.subarray(0, end))
}

function buildWebpExifChunk (orientation) {
  const tiff = buildOrientationTiff(orientation)
  const chunk = new Uint8Array(34)
  chunk[0] = 0x45 // E
  chunk[1] = 0x58 // X
  chunk[2] = 0x49 // I
  chunk[3] = 0x46 // F
  new DataView(chunk.buffer).setUint32(4, 26, true)
  chunk.set(tiff, 8)
  return chunk
}

function copyAlignedRiffChunk (bytes, start, chunkSize) {
  const pad = chunkSize & 1
  const expectedLen = 8 + chunkSize + pad
  if (start + expectedLen <= bytes.byteLength) {
    return bytes.subarray(start, start + expectedLen)
  }
  const out = new Uint8Array(expectedLen)
  out.set(bytes.subarray(start, start + 8 + chunkSize), 0)
  return out
}

/**
 * Inspect a RIFF/WebP container and return its ForensicReport.
 * @param {Uint8Array | ArrayBuffer} input
 */
export function inspectWebp (input) {
  const bytes = toBytes(input)
  const len = bytes.byteLength
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  const segments = []
  let orientation = null
  let hasColorProfile = false
  let exif = null
  let xmp = null
  let thumbnail = null
  let trailingData = null
  let hasExifLeak = false
  let hasGpsLeak = false
  let hasXmpLeak = false
  let hasAiLeak = false

  const riffSize = len >= 8 ? view.getUint32(4, true) : 0
  const riffEnd = 8 + riffSize
  if (riffSize >= 4 && len > riffEnd) {
    trailingData = { offset: riffEnd, byteLength: len - riffEnd }
  }

  const walkEnd = riffSize >= 4 ? Math.min(len, riffEnd) : 12
  let pos = 12

  while (pos + 8 <= walkEnd) {
    const fourcc = readAscii4(bytes, pos)
    const chunkSize = view.getUint32(pos + 4, true)
    if (chunkSize > walkEnd || pos + 8 + chunkSize > walkEnd) break

    const pad = chunkSize & 1
    const totalLen = Math.min(walkEnd - pos, 8 + chunkSize + pad)
    const dataStart = pos + 8
    const data = bytes.subarray(dataStart, dataStart + chunkSize)
    const removable = !WEBP_SAFE_CHUNKS.has(fourcc) && fourcc !== 'ICCP'

    segments.push({
      kind: fourcc,
      offset: pos,
      length: totalLen,
      removable,
      summary: WEBP_SUMMARIES.get(fourcc) || `RIFF chunk ${fourcc}`
    })

    pos += totalLen

    if (fourcc === 'ICCP') {
      hasColorProfile = true
      continue
    }

    if (fourcc === 'EXIF') {
      const hasPrefix = startsWithBytes(data, SIG_EXIF)
      const tiffSlice = hasPrefix ? data.subarray(6) : data
      const tiffBase = dataStart + (hasPrefix ? 6 : 0)
      const parsed = parseTiff(tiffSlice, tiffBase)
      if (parsed.valid) {
        if (exif === null) exif = parsed.exif
        if (orientation === null && parsed.orientation !== null) {
          orientation = parsed.orientation
        }
        if (thumbnail === null && parsed.thumbnail !== null) {
          thumbnail = parsed.thumbnail
        }
        if (parsed.hasGpsEntries) hasGpsLeak = true
        if (parsed.hasNonOrientationTag || Object.keys(parsed.exif.ifd0).length === 0) {
          hasExifLeak = true
        }
      } else {
        hasExifLeak = true
      }
      continue
    }

    if (fourcc === 'XMP ' || fourcc === 'XMP\0') {
      const xml = decodeTrimmedUtf8(data)
      xmp = xmp === null ? xml : `${xmp}\n${xml}`
      hasXmpLeak = true
      continue
    }

    if (removable) {
      const { isC2pa } = detectJumbfC2pa(data)
      if (isC2pa) hasAiLeak = true
    }
  }

  if (trailingData !== null) {
    segments.push({
      kind: 'TRAILING',
      offset: trailingData.offset,
      length: trailingData.byteLength,
      removable: true,
      summary: `Trailing post-RIFF data (${trailingData.byteLength} bytes)`
    })
  }

  return buildForensicReport({
    format: 'webp',
    byteLength: len,
    orientation,
    hasColorProfile,
    segments,
    exif,
    xmp,
    textChunks: [],
    thumbnail,
    trailingData,
    hasExifLeak,
    hasGpsLeak,
    hasXmpLeak,
    hasAiLeak
  })
}

/**
 * Losslessly scrub EXIF/XMP/unknown RIFF chunks and trailing metadata from a RIFF/WebP container,
 * rewriting VP8X feature flags and riffSize while keeping RFC 9649 VP8/VP8L/ALPH/ANIM bitstreams intact.
 * @param {Uint8Array | ArrayBuffer} input
 * @param {{ preserveOrientation?: boolean, preserveColorProfile?: boolean }} [options]
 */
export function scrubWebp (input, options = {}) {
  const { preserveOrientation = true, preserveColorProfile = true } = options
  const bytes = toBytes(input)
  const len = bytes.byteLength
  const report = inspectWebp(bytes)
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  const riffSize = len >= 8 ? view.getUint32(4, true) : 0
  const walkEnd = riffSize >= 4 ? Math.min(len, 8 + riffSize) : 12

  const parsedChunks = []
  let hasVp8x = false
  let hasIccp = false
  let pos = 12
  while (pos + 8 <= walkEnd) {
    const fourcc = readAscii4(bytes, pos)
    const chunkSize = view.getUint32(pos + 4, true)
    if (chunkSize > walkEnd || pos + 8 + chunkSize > walkEnd) break

    if (fourcc === 'VP8X' && chunkSize >= 10) hasVp8x = true
    if (fourcc === 'ICCP') hasIccp = true
    parsedChunks.push({ fourcc, chunkSize, start: pos })

    const pad = chunkSize & 1
    pos += Math.min(walkEnd - pos, 8 + chunkSize + pad)
  }

  const willKeepIccp = Boolean(preserveColorProfile && hasIccp)
  const reinjectOrientation = Boolean(
    preserveOrientation &&
    hasVp8x &&
    report.orientation !== null &&
    report.orientation >= 2 &&
    report.orientation <= 8
  )
  const orientationPreserved = reinjectOrientation ? report.orientation : null

  const riffHeader = new Uint8Array(12)
  riffHeader.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])
  const outChunks = [riffHeader]
  let colorProfilePreserved = false

  for (const ch of parsedChunks) {
    if (ch.fourcc === 'ICCP') {
      if (willKeepIccp) {
        colorProfilePreserved = true
        outChunks.push(copyAlignedRiffChunk(bytes, ch.start, ch.chunkSize))
      }
      continue
    }

    if (!WEBP_SAFE_CHUNKS.has(ch.fourcc)) {
      // Drop EXIF, XMP, C2PA/JUMBF, and any non-standard RIFF metadata chunks
      continue
    }

    if (ch.fourcc === 'VP8X' && ch.chunkSize >= 10) {
      const vp8xCopy = copyAlignedRiffChunk(bytes, ch.start, ch.chunkSize).slice()
      let flags = vp8xCopy[8]
      flags &= ~0x04 // Clear XMP flag always
      if (!willKeepIccp) {
        flags &= ~0x20 // Clear ICCP flag when ICCP is dropped or absent
      }
      if (reinjectOrientation) {
        flags |= 0x08 // Set EXIF flag for minimal orientation chunk
      } else {
        flags &= ~0x08 // Clear EXIF flag
      }
      vp8xCopy[8] = flags
      outChunks.push(vp8xCopy)
      continue
    }

    outChunks.push(copyAlignedRiffChunk(bytes, ch.start, ch.chunkSize))
  }

  if (reinjectOrientation) {
    outChunks.push(buildWebpExifChunk(/** @type {number} */ (orientationPreserved)))
  }

  const data = concatBytes(outChunks)
  new DataView(data.buffer).setUint32(4, data.byteLength - 8, true)

  const beforeBytes = len
  const afterBytes = data.byteLength

  return {
    data,
    format: /** @type {'webp'} */ ('webp'),
    orientationPreserved,
    colorProfilePreserved,
    beforeBytes,
    afterBytes,
    removedBytes: Math.max(0, beforeBytes - afterBytes),
    report
  }
}
