import { crc32 } from './crc32.js'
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
const SIG_EXIF = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] // "Exif\0\0"
const MAX_INFLATE_BYTES = 4 * 1024 * 1024

export const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

export const PNG_COLOR_CHUNKS = new Set([
  'iCCP',
  'sRGB',
  'gAMA',
  'cHRM',
  'cICP',
  'mDCv',
  'cLLI'
])

export const PNG_SAFE_CHUNKS = new Set([
  'IHDR',
  'PLTE',
  'tRNS',
  'pHYs',
  'bKGD',
  'sBIT',
  'hIST',
  'sPLT',
  'acTL',
  'fcTL',
  'fdAT',
  'IDAT',
  'IEND'
])

const CHUNK_SUMMARIES = new Map([
  ['IHDR', 'PNG image header'],
  ['PLTE', 'Palette table'],
  ['tRNS', 'Transparency data'],
  ['pHYs', 'Physical pixel dimensions'],
  ['bKGD', 'Default background color'],
  ['sBIT', 'Significant bits per sample'],
  ['hIST', 'Palette histogram'],
  ['sPLT', 'Suggested palette'],
  ['IDAT', 'Compressed image data'],
  ['IEND', 'Image trailer'],
  ['acTL', 'APNG animation control'],
  ['fcTL', 'APNG frame control'],
  ['fdAT', 'APNG frame data'],
  ['eXIf', 'EXIF TIFF metadata chunk'],
  ['tEXt', 'Uncompressed Latin-1 text metadata'],
  ['zTXt', 'Deflate-compressed Latin-1 text metadata'],
  ['iTXt', 'International UTF-8 text metadata'],
  ['tIME', 'Last-modification timestamp'],
  ['dSIG', 'Digital signature chunk'],
  ['caBX', 'C2PA / JUMBF Content Credentials chunk'],
  ['iCCP', 'Embedded ICC color profile'],
  ['sRGB', 'Standard RGB color space intent'],
  ['gAMA', 'Image gamma'],
  ['cHRM', 'Primary chromaticities'],
  ['cICP', 'Coding-independent code points (HDR)'],
  ['mDCv', 'Mastering display color volume'],
  ['cLLI', 'Content light level information']
])

function decodeLatin1 (bytes) {
  let out = ''
  const step = 4096
  for (let i = 0; i < bytes.byteLength; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.byteLength))
    out += String.fromCharCode(...slice)
  }
  return out
}

function readAscii4 (bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3]
  )
}

function buildPngExifChunk (orientation) {
  const tiff = buildOrientationTiff(orientation)
  const chunk = new Uint8Array(38)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, 26, false)
  chunk[4] = 0x65 // e
  chunk[5] = 0x58 // X
  chunk[6] = 0x49 // I
  chunk[7] = 0x66 // f
  chunk.set(tiff, 8)
  view.setUint32(34, crc32(chunk.subarray(4, 34)), false)
  return chunk
}

/**
 * Inflate zlib-wrapped deflate bytes using standard DecompressionStream('deflate')
 * with a strict max decompressed output guard.
 * @param {Uint8Array} compressedBytes
 * @param {number} [maxBytes=4194304]
 * @returns {Promise<Uint8Array | null>}
 */
export async function inflateDeflate (compressedBytes, maxBytes = MAX_INFLATE_BYTES) {
  if (typeof DecompressionStream !== 'function' || maxBytes <= 0) {
    return null
  }
  const ds = new DecompressionStream('deflate')
  const writer = ds.writable.getWriter()
  const reader = ds.readable.getReader()

  const writePromise = (async () => {
    try {
      await writer.write(compressedBytes)
      await writer.close()
    } catch {
      // Stream errors/cancellations are handled on the reader side
    }
  })()

  const chunks = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try {
          await reader.cancel('Max inflate output exceeded')
        } catch {
          // Ignore cancellation rejection
        }
        await writePromise
        return null
      }
      chunks.push(value)
    }
    await writePromise
    return concatBytes(chunks)
  } catch {
    try {
      await reader.cancel()
    } catch {
      // Ignore cancellation rejection
    }
    await writePromise
    return null
  }
}

function scanPngInternal (bytes) {
  const len = bytes.byteLength
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  const segments = []
  const textChunks = []
  const pendingInflates = []
  let orientation = null
  let hasColorProfile = false
  let exif = null
  let xmp = null
  let thumbnail = null
  let trailingData = null
  let hasExifLeak = false
  let hasGpsLeak = false
  let hasXmpLeak = false
  let hasTextLeak = false
  let hasAiLeak = false

  let pos = 8
  while (pos + 8 <= len) {
    const chunkLen = view.getUint32(pos, false)
    if (chunkLen > len || pos + 12 + chunkLen > len) break

    const type = readAscii4(bytes, pos + 4)
    const dataStart = pos + 8
    const data = bytes.subarray(dataStart, dataStart + chunkLen)
    const totalLen = 12 + chunkLen
    const isColorChunk = PNG_COLOR_CHUNKS.has(type)
    const removable = !PNG_SAFE_CHUNKS.has(type) && !isColorChunk

    segments.push({
      kind: type,
      offset: pos,
      length: totalLen,
      removable,
      summary: CHUNK_SUMMARIES.get(type) || `PNG chunk ${type}`
    })

    pos += totalLen

    if (isColorChunk) {
      hasColorProfile = true
      continue
    }

    if (type === 'eXIf') {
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

    if (type === 'tEXt') {
      hasTextLeak = true
      const nul = data.indexOf(0)
      if (nul !== -1) {
        const key = decodeLatin1(data.subarray(0, nul))
        const value = decodeLatin1(data.subarray(nul + 1))
        textChunks.push({
          chunkType: 'tEXt',
          key,
          value,
          compressed: false,
          isAiPrompt: checkAiPrompt(key, value)
        })
      }
      continue
    }

    if (type === 'zTXt') {
      hasTextLeak = true
      const nul = data.indexOf(0)
      if (nul !== -1 && nul + 2 <= data.byteLength) {
        const key = decodeLatin1(data.subarray(0, nul))
        const compMethod = data[nul + 1]
        const compBytes = data.subarray(nul + 2)
        const entry = {
          chunkType: /** @type {'zTXt'} */ ('zTXt'),
          key,
          value: null,
          compressed: true,
          isAiPrompt: checkAiPrompt(key, null)
        }
        const idx = textChunks.length
        textChunks.push(entry)
        if (compMethod === 0) {
          pendingInflates.push({ idx, compBytes, encoding: 'latin1' })
        }
      }
      continue
    }

    if (type === 'iTXt') {
      hasTextLeak = true
      const nul1 = data.indexOf(0)
      if (nul1 !== -1 && nul1 + 3 <= data.byteLength) {
        const key = decodeLatin1(data.subarray(0, nul1))
        const compFlag = data[nul1 + 1]
        const compMethod = data[nul1 + 2]
        const nul2 = data.indexOf(0, nul1 + 3)
        const nul3 = nul2 !== -1 ? data.indexOf(0, nul2 + 1) : -1
        if (nul3 !== -1) {
          const textBytes = data.subarray(nul3 + 1)
          const isXmpKey = key === 'XML:com.adobe.xmp'
          if (isXmpKey) hasXmpLeak = true

          if (compFlag === 0) {
            const value = UTF8_DECODER.decode(textBytes)
            if (isXmpKey && xmp === null) xmp = value
            textChunks.push({
              chunkType: 'iTXt',
              key,
              value,
              compressed: false,
              isAiPrompt: checkAiPrompt(key, value)
            })
          } else {
            const idx = textChunks.length
            textChunks.push({
              chunkType: 'iTXt',
              key,
              value: null,
              compressed: true,
              isAiPrompt: checkAiPrompt(key, null)
            })
            if (compFlag === 1 && compMethod === 0) {
              pendingInflates.push({ idx, compBytes: textBytes, encoding: 'utf8', isXmpKey })
            }
          }
        }
      }
      continue
    }

    if (type === 'IEND') {
      if (pos < len) {
        trailingData = { offset: pos, byteLength: len - pos }
        segments.push({
          kind: 'TRAILING',
          offset: pos,
          length: len - pos,
          removable: true,
          summary: `Trailing post-IEND data (${len - pos} bytes)`
        })
      }
      break
    }

    if (removable) {
      const { isC2pa } = detectJumbfC2pa(data)
      if (isC2pa) hasAiLeak = true
    }
  }

  return {
    state: {
      format: /** @type {'png'} */ ('png'),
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
      hasXmpLeak,
      hasTextLeak,
      hasAiLeak
    },
    pendingInflates
  }
}

/**
 * Synchronously inspect a PNG container (compressed zTXt/iTXt chunks have value: null).
 * @param {Uint8Array | ArrayBuffer} input
 */
export function inspectPng (input) {
  const bytes = toBytes(input)
  const { state } = scanPngInternal(bytes)
  return buildForensicReport(state)
}

/**
 * Asynchronously inspect a PNG container, inflating compressed zTXt/iTXt chunks
 * via DecompressionStream('deflate') with a cumulative 4 MB output guard.
 * @param {Uint8Array | ArrayBuffer} input
 */
export async function inspectPngAsync (input) {
  const bytes = toBytes(input)
  const { state, pendingInflates } = scanPngInternal(bytes)

  let remainingBudget = MAX_INFLATE_BYTES
  for (const job of pendingInflates) {
    const inflated = await inflateDeflate(job.compBytes, remainingBudget)
    if (inflated !== null) {
      remainingBudget -= inflated.byteLength
      const text = job.encoding === 'utf8'
        ? UTF8_DECODER.decode(inflated)
        : decodeLatin1(inflated)
      const chunk = state.textChunks[job.idx]
      chunk.value = text
      chunk.isAiPrompt = checkAiPrompt(chunk.key, text)
      if (job.isXmpKey && state.xmp === null) {
        state.xmp = text
      }
    }
  }

  return buildForensicReport(state)
}

/**
 * Losslessly scrub non-display ancillary metadata chunks from a PNG container while keeping
 * safe display/APNG bitstreams, color profile chunks (optional), and display orientation (optional).
 * @param {Uint8Array | ArrayBuffer} input
 * @param {{ preserveOrientation?: boolean, preserveColorProfile?: boolean }} [options]
 */
export function scrubPng (input, options = {}) {
  const { preserveOrientation = true, preserveColorProfile = true } = options
  const bytes = toBytes(input)
  const len = bytes.byteLength
  const report = inspectPng(bytes)
  const view = new DataView(bytes.buffer, bytes.byteOffset, len)

  const targetOrientation = (
    preserveOrientation &&
    report.orientation !== null &&
    report.orientation >= 2 &&
    report.orientation <= 8
  )
    ? report.orientation
    : null

  const outChunks = [bytes.subarray(0, Math.min(8, len))]
  let injectedOrientation = false
  let colorProfilePreserved = false

  let pos = 8
  while (pos + 8 <= len) {
    const chunkLen = view.getUint32(pos, false)
    if (chunkLen > len || pos + 12 + chunkLen > len) break

    const type = readAscii4(bytes, pos + 4)
    const totalLen = 12 + chunkLen
    const rawChunk = bytes.subarray(pos, pos + totalLen)
    pos += totalLen

    if (PNG_COLOR_CHUNKS.has(type)) {
      if (preserveColorProfile) {
        colorProfilePreserved = true
        outChunks.push(rawChunk)
      }
      continue
    }

    if (!PNG_SAFE_CHUNKS.has(type)) {
      // Drop all metadata and unknown ancillary chunks (eXIf, tEXt, zTXt, iTXt, tIME, dSIG, caBX, etc.)
      continue
    }

    outChunks.push(rawChunk)

    if (type === 'IHDR' && targetOrientation !== null && !injectedOrientation) {
      outChunks.push(buildPngExifChunk(targetOrientation))
      injectedOrientation = true
    }

    if (type === 'IEND') {
      break
    }
  }

  const data = concatBytes(outChunks)
  const beforeBytes = len
  const afterBytes = data.byteLength

  return {
    data,
    format: /** @type {'png'} */ ('png'),
    orientationPreserved: injectedOrientation ? targetOrientation : null,
    colorProfilePreserved,
    beforeBytes,
    afterBytes,
    removedBytes: Math.max(0, beforeBytes - afterBytes),
    report
  }
}
