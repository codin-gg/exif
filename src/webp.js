import { toBytes, startsWithBytes, buildForensicReport } from './detect.js'
import { parseTiff } from './tiff.js'

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })
const SIG_EXIF = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] // "Exif\0\0"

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
    const removable = fourcc === 'EXIF' || fourcc === 'XMP ' || fourcc === 'XMP\0'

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
    hasXmpLeak
  })
}
