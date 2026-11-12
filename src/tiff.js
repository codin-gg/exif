import { toBytes } from './detect.js'

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })
const UTF16LE_DECODER = new TextDecoder('utf-16le', { fatal: false })
const UTF16BE_DECODER = new TextDecoder('utf-16be', { fatal: false })

const TYPE_SIZES = new Uint8Array([
  0, // 0 unused
  1, // 1 BYTE
  1, // 2 ASCII
  2, // 3 SHORT
  4, // 4 LONG
  8, // 5 RATIONAL
  1, // 6 SBYTE
  1, // 7 UNDEFINED
  2, // 8 SSHORT
  4, // 9 SLONG
  8, // 10 SRATIONAL
  4, // 11 FLOAT
  8  // 12 DOUBLE
])

const IFD0_STRING_TAGS = new Map([
  [0x010F, 'Make'],
  [0x0110, 'Model'],
  [0x0131, 'Software'],
  [0x0132, 'DateTime'],
  [0x013B, 'Artist'],
  [0x8298, 'Copyright']
])

const EXIF_STRING_TAGS = new Map([
  [0x9003, 'DateTimeOriginal'],
  [0xA431, 'BodySerialNumber'],
  [0xA434, 'LensModel']
])

const MAX_IFD_ENTRIES = 512

function decodeAscii (bytes) {
  const nul = bytes.indexOf(0)
  const slice = nul === -1 ? bytes : bytes.subarray(0, nul)
  return UTF8_DECODER.decode(slice).trim()
}

function decodeUserComment (bytes, type, littleEndian) {
  if (type === 2) return decodeAscii(bytes)
  if (bytes.byteLength >= 8) {
    const isAsciiPrefix =
      bytes[0] === 0x41 &&
      bytes[1] === 0x53 &&
      bytes[2] === 0x43 &&
      bytes[3] === 0x49 &&
      bytes[4] === 0x49 &&
      bytes[5] === 0x00 &&
      bytes[6] === 0x00 &&
      bytes[7] === 0x00
    const isZeroPrefix =
      bytes[0] === 0 &&
      bytes[1] === 0 &&
      bytes[2] === 0 &&
      bytes[3] === 0 &&
      bytes[4] === 0 &&
      bytes[5] === 0 &&
      bytes[6] === 0 &&
      bytes[7] === 0
    if (isAsciiPrefix || isZeroPrefix) {
      return decodeAscii(bytes.subarray(8))
    }
    const isUnicodePrefix =
      bytes[0] === 0x55 &&
      bytes[1] === 0x4E &&
      bytes[2] === 0x49 &&
      bytes[3] === 0x43 &&
      bytes[4] === 0x4F &&
      bytes[5] === 0x44 &&
      bytes[6] === 0x45 &&
      bytes[7] === 0x00
    if (isUnicodePrefix) {
      const payload = bytes.subarray(8)
      const evenPayload = payload.byteLength & 1 ? payload.subarray(0, payload.byteLength - 1) : payload
      const decoder = littleEndian ? UTF16LE_DECODER : UTF16BE_DECODER
      return decoder.decode(evenPayload).replaceAll('\0', '').trim()
    }
  }
  return decodeAscii(bytes)
}

function readUintValue (view, type, offset, littleEndian) {
  if (type === 1) return view.getUint8(offset)
  if (type === 3) return view.getUint16(offset, littleEndian)
  if (type === 4) return view.getUint32(offset, littleEndian)
  return null
}

function readIfd (bytes, view, ifdOffset, littleEndian, visited) {
  if (ifdOffset < 8 || ifdOffset + 2 > bytes.byteLength || visited.has(ifdOffset)) {
    return { entries: [], nextIfdOffset: 0 }
  }
  visited.add(ifdOffset)

  const rawCount = view.getUint16(ifdOffset, littleEndian)
  const count = Math.min(rawCount, MAX_IFD_ENTRIES)
  const entries = []

  for (let i = 0; i < count; i++) {
    const entryPos = ifdOffset + 2 + i * 12
    if (entryPos + 12 > bytes.byteLength) break

    const tag = view.getUint16(entryPos, littleEndian)
    const type = view.getUint16(entryPos + 2, littleEndian)
    const valCount = view.getUint32(entryPos + 4, littleEndian)
    const typeSize = type < TYPE_SIZES.length ? TYPE_SIZES[type] : 0

    if (typeSize === 0 || valCount > bytes.byteLength) {
      entries.push({ tag, type, valCount, valOffset: -1, byteWidth: 0 })
      continue
    }

    const byteWidth = typeSize * valCount
    const valOffset = byteWidth <= 4
      ? entryPos + 8
      : view.getUint32(entryPos + 8, littleEndian)

    if (valOffset + byteWidth > bytes.byteLength) {
      entries.push({ tag, type, valCount, valOffset: -1, byteWidth: 0 })
      continue
    }

    entries.push({ tag, type, valCount, valOffset, byteWidth })
  }

  let nextIfdOffset = 0
  const nextPtrPos = ifdOffset + 2 + rawCount * 12
  if (rawCount <= MAX_IFD_ENTRIES && nextPtrPos + 4 <= bytes.byteLength) {
    nextIfdOffset = view.getUint32(nextPtrPos, littleEndian)
  }

  return { entries, nextIfdOffset }
}

/**
 * Parse raw TIFF / EXIF payload starting at "II" or "MM".
 * @param {Uint8Array | ArrayBuffer} input
 * @returns {{
 *   valid: boolean,
 *   orientation: 1|2|3|4|5|6|7|8|null,
 *   exif: { ifd0: Record<string, unknown>, exifIfd: Record<string, unknown>, gps: null },
 *   hasNonOrientationTag: boolean
 * }}
 */
export function parseTiff (input) {
  const bytes = toBytes(input)
  const empty = {
    valid: false,
    orientation: null,
    exif: null,
    hasNonOrientationTag: false
  }

  if (bytes.byteLength < 8) return empty

  let littleEndian
  if (bytes[0] === 0x49 && bytes[1] === 0x49) {
    littleEndian = true
  } else if (bytes[0] === 0x4D && bytes[1] === 0x4D) {
    littleEndian = false
  } else {
    return empty
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint16(2, littleEndian) !== 0x002A) return empty

  const ifd0Offset = view.getUint32(4, littleEndian)
  const visited = new Set()
  const ifd0Result = readIfd(bytes, view, ifd0Offset, littleEndian, visited)

  const ifd0 = {}
  const exifIfd = {}
  let orientation = null
  let hasNonOrientationTag = false
  let exifSubIfdOffset = 0

  for (const entry of ifd0Result.entries) {
    if (entry.tag !== 0x0112) {
      hasNonOrientationTag = true
    }
    if (entry.valOffset < 0 || entry.valCount === 0) continue

    if (entry.tag === 0x0112) {
      const ori = readUintValue(view, entry.type, entry.valOffset, littleEndian)
      if (ori !== null) {
        ifd0.Orientation = ori
        if (ori >= 1 && ori <= 8) orientation = /** @type {1|2|3|4|5|6|7|8} */ (ori)
      }
    } else if (entry.tag === 0x8769) {
      const ptr = readUintValue(view, entry.type, entry.valOffset, littleEndian)
      if (ptr !== null) exifSubIfdOffset = ptr
    } else if (IFD0_STRING_TAGS.has(entry.tag)) {
      ifd0[IFD0_STRING_TAGS.get(entry.tag)] = decodeAscii(
        bytes.subarray(entry.valOffset, entry.valOffset + entry.byteWidth)
      )
    }
  }

  if (exifSubIfdOffset > 0) {
    const subResult = readIfd(bytes, view, exifSubIfdOffset, littleEndian, visited)
    if (subResult.entries.length > 0) hasNonOrientationTag = true
    for (const entry of subResult.entries) {
      if (entry.valOffset < 0 || entry.valCount === 0) continue
      if (entry.tag === 0x9286) {
        exifIfd.UserComment = decodeUserComment(
          bytes.subarray(entry.valOffset, entry.valOffset + entry.byteWidth),
          entry.type,
          littleEndian
        )
      } else if (EXIF_STRING_TAGS.has(entry.tag)) {
        exifIfd[EXIF_STRING_TAGS.get(entry.tag)] = decodeAscii(
          bytes.subarray(entry.valOffset, entry.valOffset + entry.byteWidth)
        )
      }
    }
  }

  return {
    valid: true,
    orientation,
    exif: { ifd0, exifIfd, gps: null },
    hasNonOrientationTag
  }
}
