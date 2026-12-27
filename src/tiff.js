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
  [0x010E, 'ImageDescription'],
  [0x010F, 'Make'],
  [0x0110, 'Model'],
  [0x0131, 'Software'],
  [0x0132, 'DateTime'],
  [0x013B, 'Artist'],
  [0x013C, 'HostComputer'],
  [0x8298, 'Copyright']
])

const IFD0_XP_TAGS = new Map([
  [0x9C9B, 'XPTitle'],
  [0x9C9C, 'XPComment'],
  [0x9C9D, 'XPAuthor'],
  [0x9C9E, 'XPKeywords'],
  [0x9C9F, 'XPSubject']
])

const EXIF_STRING_TAGS = new Map([
  [0x9003, 'DateTimeOriginal'],
  [0x9004, 'DateTimeDigitized'],
  [0x9010, 'OffsetTime'],
  [0x9011, 'OffsetTimeOriginal'],
  [0xA420, 'ImageUniqueID'],
  [0xA430, 'CameraOwnerName'],
  [0xA431, 'BodySerialNumber'],
  [0xA434, 'LensModel'],
  [0xA435, 'LensSerialNumber']
])

const MAX_IFD_ENTRIES = 512
const MAX_VISITED_IFDS = 16

function decodeAscii (bytes) {
  const nul = bytes.indexOf(0)
  const slice = nul === -1 ? bytes : bytes.subarray(0, nul)
  return UTF8_DECODER.decode(slice).trim()
}

function decodeXpUtf16Le (bytes) {
  const even = bytes.byteLength & 1 ? bytes.subarray(0, bytes.byteLength - 1) : bytes
  return UTF16LE_DECODER.decode(even).replaceAll('\0', '').trim()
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

function readRationalPair (view, type, offset, littleEndian) {
  if (type === 5) {
    return [view.getUint32(offset, littleEndian), view.getUint32(offset + 4, littleEndian)]
  }
  if (type === 10) {
    return [view.getInt32(offset, littleEndian), view.getInt32(offset + 4, littleEndian)]
  }
  return null
}

function readRationalNumber (view, entry, littleEndian) {
  const pair = readRationalPair(view, entry.type, entry.valOffset, littleEndian)
  return pair && pair[1] !== 0 ? pair[0] / pair[1] : null
}

function readRationalTriple (view, entry, littleEndian) {
  if ((entry.type !== 5 && entry.type !== 10) || entry.valCount < 3 || entry.valOffset < 0) {
    return null
  }
  const out = [0, 0, 0]
  for (let i = 0; i < 3; i++) {
    const pair = readRationalPair(view, entry.type, entry.valOffset + i * 8, littleEndian)
    out[i] = pair[1] === 0 ? 0 : pair[0] / pair[1]
  }
  return out
}

function pad2 (n) {
  return String(Math.max(0, Math.trunc(n))).padStart(2, '0')
}

function formatGpsTimestamp (dateRaw, timeTriple) {
  let datePart = null
  if (dateRaw && /^\d{4}:\d{2}:\d{2}$/.test(dateRaw)) {
    datePart = dateRaw.replaceAll(':', '-')
  } else if (dateRaw) {
    datePart = dateRaw
  }

  let timePart = null
  if (timeTriple) {
    const [h, m, s] = timeTriple
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s)) {
      const secInt = Math.trunc(s)
      const frac = s - secInt
      const secStr = frac > 1e-4
        ? s.toFixed(3).replace(/0+$/, '').padStart(2, '0')
        : pad2(secInt)
      timePart = `${pad2(h)}:${pad2(m)}:${secStr}Z`
    }
  }

  if (datePart && timePart) return `${datePart}T${timePart}`
  if (datePart) return datePart
  if (timePart) return timePart
  return null
}

function parseGpsIfd (bytes, view, entries, littleEndian) {
  let latRef = 'N'
  let lonRef = 'E'
  let latTriple = null
  let lonTriple = null
  let altRef = 0
  let altitude = null
  let timeTriple = null
  let dateStamp = null
  let direction = null
  let speed = null
  let hPositioningError = null

  for (const entry of entries) {
    if (entry.valOffset < 0 || entry.valCount === 0) continue
    const slice = bytes.subarray(entry.valOffset, entry.valOffset + entry.byteWidth)
    switch (entry.tag) {
      case 0x0001:
        latRef = decodeAscii(slice).toUpperCase()
        break
      case 0x0002:
        latTriple = readRationalTriple(view, entry, littleEndian)
        break
      case 0x0003:
        lonRef = decodeAscii(slice).toUpperCase()
        break
      case 0x0004:
        lonTriple = readRationalTriple(view, entry, littleEndian)
        break
      case 0x0005:
        altRef = view.getUint8(entry.valOffset)
        break
      case 0x0006:
        altitude = readRationalNumber(view, entry, littleEndian)
        break
      case 0x0007:
        timeTriple = readRationalTriple(view, entry, littleEndian)
        break
      case 0x000D:
        speed = readRationalNumber(view, entry, littleEndian)
        break
      case 0x0011:
        direction = readRationalNumber(view, entry, littleEndian)
        break
      case 0x001D:
        dateStamp = decodeAscii(slice)
        break
      case 0x001F:
        hPositioningError = readRationalNumber(view, entry, littleEndian)
        break
    }
  }

  if (!latTriple || !lonTriple) return null

  let lat = latTriple[0] + latTriple[1] / 60 + latTriple[2] / 3600
  let lon = lonTriple[0] + lonTriple[1] / 60 + lonTriple[2] / 3600
  if (latRef.startsWith('S')) lat = -Math.abs(lat)
  if (lonRef.startsWith('W')) lon = -Math.abs(lon)
  if (lat === 0) lat = 0
  if (lon === 0) lon = 0

  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return null
  }

  let signedAlt = altitude
  if (signedAlt !== null) {
    if (altRef === 1) signedAlt = -Math.abs(signedAlt)
    if (signedAlt === 0) signedAlt = 0
  }

  /** @type {import('./index.js').GpsInfo} */
  const gpsOut = {
    lat,
    lon,
    altitude: signedAlt,
    timestamp: formatGpsTimestamp(dateStamp, timeTriple)
  }
  if (direction !== null) gpsOut.direction = direction
  if (speed !== null) gpsOut.speed = speed
  if (hPositioningError !== null) gpsOut.hPositioningError = hPositioningError

  return gpsOut
}

function readIfd (bytes, view, ifdOffset, littleEndian, visited) {
  if (
    ifdOffset < 8 ||
    ifdOffset + 2 > bytes.byteLength ||
    visited.has(ifdOffset) ||
    visited.size >= MAX_VISITED_IFDS
  ) {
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
 * @param {number} [baseOffset=0] - Byte offset of TIFF header within outer container
 */
export function parseTiff (input, baseOffset = 0) {
  const bytes = toBytes(input)
  const empty = {
    valid: false,
    orientation: null,
    exif: null,
    thumbnail: null,
    hasNonOrientationTag: false,
    hasGpsEntries: false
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
  let hasGpsEntries = false
  let exifSubIfdOffset = 0
  let gpsSubIfdOffset = 0

  for (const entry of ifd0Result.entries) {
    if (entry.tag !== 0x0112) {
      hasNonOrientationTag = true
    }
    if (entry.valOffset < 0 || entry.valCount === 0) {
      if (entry.tag === 0x0112) hasNonOrientationTag = true
      continue
    }

    if (entry.tag === 0x0112) {
      const ori = readUintValue(view, entry.type, entry.valOffset, littleEndian)
      if (ori !== null && ori >= 1 && ori <= 8) {
        ifd0.Orientation = ori
        orientation = /** @type {1|2|3|4|5|6|7|8} */ (ori)
      } else {
        hasNonOrientationTag = true
      }
    } else if (entry.tag === 0x8769) {
      const ptr = readUintValue(view, entry.type, entry.valOffset, littleEndian)
      if (ptr !== null) exifSubIfdOffset = ptr
    } else if (entry.tag === 0x8825) {
      const ptr = readUintValue(view, entry.type, entry.valOffset, littleEndian)
      if (ptr !== null) gpsSubIfdOffset = ptr
    } else if (IFD0_STRING_TAGS.has(entry.tag)) {
      ifd0[IFD0_STRING_TAGS.get(entry.tag)] = decodeAscii(
        bytes.subarray(entry.valOffset, entry.valOffset + entry.byteWidth)
      )
    } else if (IFD0_XP_TAGS.has(entry.tag)) {
      ifd0[IFD0_XP_TAGS.get(entry.tag)] = decodeXpUtf16Le(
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

  let gps = null
  if (gpsSubIfdOffset > 0) {
    const gpsResult = readIfd(bytes, view, gpsSubIfdOffset, littleEndian, visited)
    if (gpsResult.entries.length > 0) {
      hasNonOrientationTag = true
      hasGpsEntries = true
      gps = parseGpsIfd(bytes, view, gpsResult.entries, littleEndian)
    }
  }

  let thumbnail = null
  if (ifd0Result.nextIfdOffset > 0) {
    const ifd1Result = readIfd(bytes, view, ifd0Result.nextIfdOffset, littleEndian, visited)
    if (ifd1Result.entries.length > 0) hasNonOrientationTag = true
    let thumbOffset = null
    let thumbLength = null
    for (const entry of ifd1Result.entries) {
      if (entry.valOffset < 0 || entry.valCount === 0) continue
      if (entry.tag === 0x0201) {
        thumbOffset = readUintValue(view, entry.type, entry.valOffset, littleEndian)
      } else if (entry.tag === 0x0202) {
        thumbLength = readUintValue(view, entry.type, entry.valOffset, littleEndian)
      }
    }
    if (
      thumbOffset !== null &&
      thumbLength !== null &&
      thumbLength >= 2 &&
      thumbOffset + thumbLength <= bytes.byteLength &&
      bytes[thumbOffset] === 0xFF &&
      bytes[thumbOffset + 1] === 0xD8
    ) {
      thumbnail = {
        format: 'jpeg',
        offset: baseOffset + thumbOffset,
        byteLength: thumbLength,
        data: bytes.slice(thumbOffset, thumbOffset + thumbLength)
      }
    }
  }

  return {
    valid: true,
    orientation,
    exif: { ifd0, exifIfd, gps },
    thumbnail,
    hasNonOrientationTag,
    hasGpsEntries
  }
}

/**
 * Build a minimal 26-byte big-endian ("MM") raw TIFF containing only Orientation (0x0112).
 * @param {number} orientation
 * @returns {Uint8Array}
 */
export function buildOrientationTiff (orientation) {
  const ori = Number.isInteger(orientation) && orientation >= 1 && orientation <= 8
    ? orientation
    : 1
  return new Uint8Array([
    0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08,
    0x00, 0x01,
    0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, ori, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00
  ])
}
