import {
  toBytes,
  checkAiPrompt,
  startsWithBytes,
  detectJumbfC2pa,
  concatBytes,
  buildForensicReport
} from './detect.js'
import { parseTiff, buildOrientationTiff } from './tiff.js'

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })

export const SIG_JFIF = [0x4A, 0x46, 0x49, 0x46, 0x00] // "JFIF\0"
export const SIG_JFXX = [0x4A, 0x46, 0x58, 0x58, 0x00] // "JFXX\0"
export const SIG_EXIF = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] // "Exif\0\0"
export const SIG_ICC = [0x49, 0x43, 0x43, 0x5F, 0x50, 0x52, 0x4F, 0x46, 0x49, 0x4C, 0x45, 0x00] // "ICC_PROFILE\0"
export const SIG_MPF = [0x4D, 0x50, 0x46, 0x00] // "MPF\0"
export const SIG_FPXR = [0x46, 0x50, 0x58, 0x52] // "FPXR"
export const SIG_XMP = Array.from(new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0'))
export const SIG_XMP_EXT = Array.from(new TextEncoder().encode('http://ns.adobe.com/xmp/extension/\0'))

const FRAME_MARKER_NAMES = new Map([
  [0xC0, ['SOF0', 'Baseline DCT frame header']],
  [0xC1, ['SOF1', 'Extended sequential DCT frame header']],
  [0xC2, ['SOF2', 'Progressive DCT frame header']],
  [0xC3, ['SOF3', 'Lossless sequential frame header']],
  [0xC4, ['DHT', 'Define Huffman Table']],
  [0xCC, ['DAC', 'Define Arithmetic Coding']],
  [0xDB, ['DQT', 'Define Quantization Table']],
  [0xDC, ['DNL', 'Define Number of Lines']],
  [0xDD, ['DRI', 'Define Restart Interval']]
])

function decodeTrimmedUtf8 (bytes) {
  let end = bytes.byteLength
  while (end > 0 && bytes[end - 1] === 0) end--
  return UTF8_DECODER.decode(bytes.subarray(0, end))
}

function buildOrientationApp1 (orientation) {
  const tiff = buildOrientationTiff(orientation)
  const seg = new Uint8Array(36)
  seg[0] = 0xFF
  seg[1] = 0xE1
  seg[2] = 0x00
  seg[3] = 0x22 // 34 bytes (2 length + 6 "Exif\0\0" + 26 TIFF)
  seg.set(SIG_EXIF, 4)
  seg.set(tiff, 10)
  return seg
}

function buildCleanJfifSegment (payload) {
  const clean = new Uint8Array(18)
  clean[0] = 0xFF
  clean[1] = 0xE0
  clean[2] = 0x00
  clean[3] = 0x10 // segLen = 16
  clean.set(payload.subarray(0, 12), 4)
  clean[16] = 0x00 // Xthumbnail = 0
  clean[17] = 0x00 // Ythumbnail = 0
  return clean
}

/**
 * Scan entropy-coded JPEG SOS data starting at `startPos` using native `Uint8Array.indexOf(0xFF)`,
 * returning the byte offset where the scan ends (either at the next top-level `0xFF <marker>` or EOF).
 * @param {Uint8Array} bytes
 * @param {number} startPos
 * @returns {number}
 */
export function scanEntropyData (bytes, startPos) {
  let pos = startPos
  const len = bytes.byteLength
  while (pos < len) {
    const ffStart = bytes.indexOf(0xFF, pos)
    if (ffStart === -1) return len
    pos = ffStart + 1
    while (pos < len && bytes[pos] === 0xFF) pos++
    if (pos >= len) return len
    const next = bytes[pos]
    if (next === 0x00 || (next >= 0xD0 && next <= 0xD7)) {
      pos++
      continue
    }
    return ffStart
  }
  return len
}

/**
 * Inspect a JPEG container and return its ForensicReport.
 * @param {Uint8Array | ArrayBuffer} input
 */
export function inspectJpeg (input) {
  const bytes = toBytes(input)
  const len = bytes.byteLength
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  const segments = []
  const textChunks = []
  let orientation = null
  let hasColorProfile = false
  let exif = null
  let xmp = null
  let thumbnail = null
  let trailingData = null
  let hasExifLeak = false
  let hasGpsLeak = false
  let hasGhostThumbLeak = false
  let hasXmpLeak = false
  let hasIptcLeak = false
  let hasAiLeak = false

  if (len >= 2 && bytes[0] === 0xFF && bytes[1] === 0xD8) {
    segments.push({
      kind: 'SOI',
      offset: 0,
      length: 2,
      removable: false,
      summary: 'Start of Image'
    })
  }

  let pos = 2
  while (pos < len) {
    if (bytes[pos] !== 0xFF) break
    const segStart = pos
    while (pos < len && bytes[pos] === 0xFF) pos++
    if (pos >= len) break

    const marker = bytes[pos++]
    if (marker === 0x00) break

    if (marker === 0xD9) {
      segments.push({
        kind: 'EOI',
        offset: segStart,
        length: pos - segStart,
        removable: false,
        summary: 'End of Image'
      })
      if (pos < len) {
        trailingData = { offset: pos, byteLength: len - pos }
        segments.push({
          kind: 'TRAILING',
          offset: pos,
          length: len - pos,
          removable: true,
          summary: `Trailing post-EOI data (${len - pos} bytes)`
        })
      }
      break
    }

    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
      const kind = marker === 0xD8 ? 'SOI' : marker === 0x01 ? 'TEM' : `RST${marker - 0xD0}`
      segments.push({
        kind,
        offset: segStart,
        length: pos - segStart,
        removable: false,
        summary: `${kind} standalone marker`
      })
      continue
    }

    if (pos + 2 > len) break
    const segLen = view.getUint16(pos, false)
    if (segLen < 2 || pos + segLen > len) break

    const payloadStart = pos + 2
    const payloadEnd = pos + segLen
    const payload = bytes.subarray(payloadStart, payloadEnd)
    const totalSegLen = payloadEnd - segStart
    pos = payloadEnd

    if (marker === 0xDA) {
      const scanEnd = scanEntropyData(bytes, pos)
      pos = scanEnd
      segments.push({
        kind: 'SOS',
        offset: segStart,
        length: scanEnd - segStart,
        removable: false,
        summary: `Start of Scan (${scanEnd - segStart} bytes)`
      })
      continue
    }

    if (marker === 0xE0) {
      if (startsWithBytes(payload, SIG_JFIF)) {
        const isShortMalformed = payload.byteLength < 14
        const hasRgbThumb = !isShortMalformed && (segLen > 16 || payload[12] * payload[13] > 0)
        if (hasRgbThumb) hasGhostThumbLeak = true
        segments.push({
          kind: 'APP0:JFIF',
          offset: segStart,
          length: totalSegLen,
          removable: isShortMalformed || hasRgbThumb,
          summary: isShortMalformed
            ? 'Malformed short JFIF header'
            : hasRgbThumb
              ? 'JFIF header with embedded RGB thumbnail'
              : 'JFIF header'
        })
      } else if (startsWithBytes(payload, SIG_JFXX)) {
        hasGhostThumbLeak = true
        segments.push({
          kind: 'APP0:JFXX',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'JFXX thumbnail extension'
        })
      } else {
        segments.push({
          kind: 'APP0',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'Application segment APP0'
        })
      }
      continue
    }

    if (marker === 0xE1) {
      if (startsWithBytes(payload, SIG_EXIF)) {
        const parsed = parseTiff(payload.subarray(6), payloadStart + 6)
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
        segments.push({
          kind: 'APP1:EXIF',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'EXIF TIFF metadata'
        })
      } else if (startsWithBytes(payload, SIG_XMP)) {
        const xml = decodeTrimmedUtf8(payload.subarray(SIG_XMP.length))
        xmp = xmp === null ? xml : `${xmp}\n${xml}`
        hasXmpLeak = true
        segments.push({
          kind: 'APP1:XMP',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'Adobe XMP metadata packet'
        })
      } else if (startsWithBytes(payload, SIG_XMP_EXT)) {
        const extBodyOffset = Math.min(payload.byteLength, SIG_XMP_EXT.length + 40)
        const extXml = decodeTrimmedUtf8(payload.subarray(extBodyOffset))
        if (extXml) {
          xmp = xmp === null ? extXml : `${xmp}\n${extXml}`
        }
        hasXmpLeak = true
        segments.push({
          kind: 'APP1:XMP',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'Adobe Extended XMP metadata'
        })
      } else {
        segments.push({
          kind: 'APP1',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'Application segment APP1'
        })
      }
      continue
    }

    if (marker === 0xE2) {
      if (startsWithBytes(payload, SIG_ICC)) {
        hasColorProfile = true
        segments.push({
          kind: 'APP2:ICC',
          offset: segStart,
          length: totalSegLen,
          removable: false,
          summary: 'ICC color profile'
        })
      } else if (startsWithBytes(payload, SIG_MPF)) {
        segments.push({
          kind: 'APP2:MPF',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'Multi-Picture Format directory'
        })
      } else if (startsWithBytes(payload, SIG_FPXR)) {
        segments.push({
          kind: 'APP2:FPXR',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'FlashPix extension segment'
        })
      } else {
        segments.push({
          kind: 'APP2',
          offset: segStart,
          length: totalSegLen,
          removable: true,
          summary: 'Application segment APP2'
        })
      }
      continue
    }

    if (marker === 0xEB) {
      const { isJumbf, isC2pa } = detectJumbfC2pa(payload)
      if (isC2pa) hasAiLeak = true
      segments.push({
        kind: isJumbf ? 'APP11:JUMBF' : 'APP11',
        offset: segStart,
        length: totalSegLen,
        removable: true,
        summary: isC2pa
          ? 'C2PA Content Credentials JUMBF manifest'
          : isJumbf
            ? 'JPEG XT JUMBF metadata box'
            : 'Application segment APP11'
      })
      continue
    }

    if (marker === 0xED) {
      hasIptcLeak = true
      segments.push({
        kind: 'APP13:IPTC',
        offset: segStart,
        length: totalSegLen,
        removable: true,
        summary: 'Photoshop IRB / IPTC metadata'
      })
      continue
    }

    if (marker === 0xEE) {
      segments.push({
        kind: 'APP14:Adobe',
        offset: segStart,
        length: totalSegLen,
        removable: false,
        summary: 'Adobe color transform header'
      })
      continue
    }

    if (marker >= 0xE3 && marker <= 0xEF) {
      const appNum = marker - 0xE0
      segments.push({
        kind: `APP${appNum}`,
        offset: segStart,
        length: totalSegLen,
        removable: true,
        summary: `Application segment APP${appNum}`
      })
      continue
    }

    if (marker === 0xFE) {
      const value = decodeTrimmedUtf8(payload)
      textChunks.push({
        chunkType: 'COM',
        key: '',
        value,
        compressed: false,
        isAiPrompt: checkAiPrompt('', value)
      })
      segments.push({
        kind: 'COM',
        offset: segStart,
        length: totalSegLen,
        removable: true,
        summary: 'JPEG comment segment'
      })
      continue
    }

    const known = FRAME_MARKER_NAMES.get(marker)
    const kind = known ? known[0] : `MARKER_0x${marker.toString(16).toUpperCase().padStart(2, '0')}`
    const summary = known ? known[1] : `JPEG marker ${kind}`
    segments.push({
      kind,
      offset: segStart,
      length: totalSegLen,
      removable: false,
      summary
    })
  }

  return buildForensicReport({
    format: 'jpeg',
    byteLength: len,
    orientation,
    hasColorProfile,
    segments,
    exif,
    xmp,
    textChunks,
    thumbnail,
    trailingData,
    hasExifLeak,
    hasGpsLeak,
    hasGhostThumbLeak,
    hasXmpLeak,
    hasIptcLeak,
    hasAiLeak
  })
}

/**
 * Losslessly scrub sensitive metadata from a JPEG container while preserving
 * compressed scan bitstreams, color profiles (optional), and display orientation (optional).
 * @param {Uint8Array | ArrayBuffer} input
 * @param {{ preserveOrientation?: boolean, preserveColorProfile?: boolean }} [options]
 */
export function scrubJpeg (input, options = {}) {
  const { preserveOrientation = true, preserveColorProfile = true } = options
  const bytes = toBytes(input)
  const len = bytes.byteLength
  const report = inspectJpeg(bytes)
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  const orientationPreserved = (
    preserveOrientation &&
    report.orientation !== null &&
    report.orientation >= 2 &&
    report.orientation <= 8
  )
    ? report.orientation
    : null

  const outChunks = [bytes.subarray(0, Math.min(2, len))]
  let firstKeptIsJfif = false
  let colorProfilePreserved = false

  let pos = 2
  while (pos < len) {
    if (bytes[pos] !== 0xFF) break
    const segStart = pos
    while (pos < len && bytes[pos] === 0xFF) pos++
    if (pos >= len) break

    const marker = bytes[pos++]
    if (marker === 0x00) break

    if (marker === 0xD9) {
      outChunks.push(new Uint8Array([0xFF, 0xD9]))
      break
    }

    if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) {
      outChunks.push(bytes.subarray(segStart, pos))
      continue
    }

    if (pos + 2 > len) break
    const segLen = view.getUint16(pos, false)
    if (segLen < 2 || pos + segLen > len) break

    const payloadStart = pos + 2
    const payloadEnd = pos + segLen
    const payload = bytes.subarray(payloadStart, payloadEnd)
    pos = payloadEnd

    if (marker === 0xDA) {
      const scanEnd = scanEntropyData(bytes, pos)
      outChunks.push(bytes.subarray(segStart, scanEnd))
      pos = scanEnd
      continue
    }

    if (marker === 0xE0) {
      if (startsWithBytes(payload, SIG_JFIF) && payload.byteLength >= 14) {
        const needsRewrite = segLen > 16 || payload[12] * payload[13] > 0
        const chunk = needsRewrite
          ? buildCleanJfifSegment(payload)
          : bytes.subarray(segStart, payloadEnd)
        if (outChunks.length === 1) firstKeptIsJfif = true
        outChunks.push(chunk)
      }
      continue
    }

    if (marker === 0xE1) {
      // Drop all APP1 (Exif, XMP, Extended XMP, vendor APP1)
      continue
    }

    if (marker === 0xE2) {
      if (preserveColorProfile && startsWithBytes(payload, SIG_ICC)) {
        colorProfilePreserved = true
        outChunks.push(bytes.subarray(segStart, payloadEnd))
      }
      continue
    }

    if (marker === 0xEE) {
      // Keep APP14 Adobe color transform
      outChunks.push(bytes.subarray(segStart, payloadEnd))
      continue
    }

    if ((marker >= 0xE3 && marker <= 0xEF) || marker === 0xFE) {
      // Drop APP3..APP13 (including APP11 JUMBF/C2PA), APP15, and COM
      continue
    }

    // Keep all frame, quantization, Huffman, and restart interval segments untouched
    outChunks.push(bytes.subarray(segStart, payloadEnd))
  }

  if (orientationPreserved !== null) {
    const insertIdx = firstKeptIsJfif ? 2 : 1
    outChunks.splice(insertIdx, 0, buildOrientationApp1(orientationPreserved))
  }

  const data = concatBytes(outChunks)
  const beforeBytes = len
  const afterBytes = data.byteLength

  return {
    data,
    format: /** @type {'jpeg'} */ ('jpeg'),
    orientationPreserved,
    colorProfilePreserved,
    beforeBytes,
    afterBytes,
    removedBytes: Math.max(0, beforeBytes - afterBytes),
    report
  }
}
