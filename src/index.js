import { crc32 } from './crc32.js'
import { toBytes, detectFormat, buildForensicReport } from './detect.js'
import { inspectJpeg, scrubJpeg } from './jpeg.js'
import { inspectPng, inspectPngAsync, scrubPng } from './png.js'
import { inspectWebp, scrubWebp } from './webp.js'

/**
 * @typedef {'jpeg' | 'png' | 'webp' | 'unknown'} ImageFormat
 * @typedef {'gps' | 'ghost-thumb' | 'ai-prompt' | 'exif' | 'xmp' | 'iptc' | 'text' | 'trailing'} LeakFlag
 *
 * @typedef {Object} SegmentInfo
 * @property {string} kind
 * @property {number} offset
 * @property {number} length
 * @property {boolean} removable
 * @property {string} summary
 *
 * @typedef {Object} GpsInfo
 * @property {number} lat
 * @property {number} lon
 * @property {number | null} altitude
 * @property {string | null} timestamp
 *
 * @typedef {Object} ForensicReport
 * @property {ImageFormat} format
 * @property {number} byteLength
 * @property {1|2|3|4|5|6|7|8|null} orientation
 * @property {boolean} hasColorProfile
 * @property {boolean} hasSensitiveMetadata
 * @property {LeakFlag[]} leakFlags
 * @property {SegmentInfo[]} segments
 * @property {{ ifd0: Record<string, unknown>, exifIfd: Record<string, unknown>, gps: GpsInfo | null } | null} exif
 * @property {string | null} xmp
 * @property {Array<{ chunkType: 'tEXt'|'zTXt'|'iTXt'|'COM', key: string, value: string | null, compressed: boolean, isAiPrompt: boolean }>} textChunks
 * @property {{ format: 'jpeg', offset: number, byteLength: number, data: Uint8Array } | null} thumbnail
 * @property {{ offset: number, byteLength: number } | null} trailingData
 */

const LEAK_VIOLATION_MESSAGES = {
  gps: 'GPS location metadata detected',
  'ghost-thumb': 'Embedded ghost thumbnail detected',
  'ai-prompt': 'AI generator prompt or provenance metadata detected',
  exif: 'EXIF metadata tags beyond sole Orientation (0x0112) detected',
  xmp: 'XMP metadata packet detected',
  iptc: 'IPTC / Photoshop APP13 metadata detected',
  text: 'Embedded text or comment metadata detected',
  trailing: 'Trailing data beyond container EOF detected'
}

export { crc32, detectFormat }

/**
 * Synchronously inspect binary image metadata across JPEG, PNG, and WebP containers.
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {ForensicReport}
 */
export function inspect (input) {
  const bytes = toBytes(input)
  const format = detectFormat(bytes)
  if (format === 'jpeg') return inspectJpeg(bytes)
  if (format === 'png') return inspectPng(bytes)
  if (format === 'webp') return inspectWebp(bytes)
  return buildForensicReport({ format: 'unknown', byteLength: bytes.byteLength })
}

/**
 * Asynchronously inspect binary image metadata, inflating compressed PNG zTXt/iTXt chunks
 * via standard DecompressionStream('deflate') with a 4 MB max output guard.
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {Promise<ForensicReport>}
 */
export async function inspectAsync (input) {
  const bytes = toBytes(input)
  const format = detectFormat(bytes)
  if (format === 'png') return inspectPngAsync(bytes)
  return inspect(bytes)
}

/**
 * Losslessly scrub metadata from JPEG, PNG, and WebP containers without re-encoding pixels.
 * @param {Uint8Array | ArrayBuffer} input
 * @param {{ preserveOrientation?: boolean, preserveColorProfile?: boolean }} [options]
 */
export function scrub (input, options = {}) {
  const bytes = toBytes(input)
  const format = detectFormat(bytes)
  if (format === 'unknown') {
    throw new TypeError('Unsupported image format')
  }
  const opts = options || {}
  if (format === 'jpeg') return scrubJpeg(bytes, opts)
  if (format === 'png') return scrubPng(bytes, opts)
  return scrubWebp(bytes, opts)
}

/**
 * Re-inspect an image buffer and verify zero sensitive metadata remains.
 * @param {Uint8Array | ArrayBuffer} input
 * @param {{ allowOrientationOnly?: boolean }} [options]
 * @returns {{ clean: boolean, violations: string[] }}
 */
export function verifyClean (input, options = {}) {
  const { allowOrientationOnly = true } = options || {}
  const report = inspect(input)
  const violations = []

  if (report.format === 'unknown') {
    violations.push('Unsupported or unknown image format')
    return { clean: false, violations }
  }

  for (const flag of report.leakFlags) {
    violations.push(LEAK_VIOLATION_MESSAGES[flag])
  }

  if (!allowOrientationOnly) {
    const hasExifSegment = report.exif !== null || report.segments.some(
      (s) => s.kind === 'APP1:EXIF' || s.kind === 'eXIf' || s.kind === 'EXIF'
    )
    if (hasExifSegment) {
      violations.push('EXIF segment present while allowOrientationOnly is false')
    }
  }

  return {
    clean: violations.length === 0,
    violations
  }
}
