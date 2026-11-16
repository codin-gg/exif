import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseTiff, buildOrientationTiff } from '../src/tiff.js'

/**
 * Helper to build synthetic TIFF buffers in either little-endian ('II') or big-endian ('MM').
 */
function createTiffBuilder (littleEndian) {
  const chunks = []
  let length = 0

  function alloc (size) {
    const buf = new Uint8Array(size)
    const offset = length
    chunks.push(buf)
    length += size
    return { buf, view: new DataView(buf.buffer), offset }
  }

  const header = alloc(8)
  header.buf[0] = littleEndian ? 0x49 : 0x4D
  header.buf[1] = littleEndian ? 0x49 : 0x4D
  header.view.setUint16(2, 0x002A, littleEndian)

  function setIfd0Offset (off) {
    header.view.setUint32(4, off, littleEndian)
  }

  function writeBytes (arr) {
    const block = alloc(arr.length)
    block.buf.set(arr)
    return block.offset
  }

  function writeAscii (str) {
    const encoded = new TextEncoder().encode(str + '\0')
    return { bytes: encoded, count: encoded.byteLength }
  }

  function writeRationals (pairs, signed = false) {
    const block = alloc(pairs.length * 8)
    for (let i = 0; i < pairs.length; i++) {
      if (signed) {
        block.view.setInt32(i * 8, pairs[i][0], littleEndian)
        block.view.setInt32(i * 8 + 4, pairs[i][1], littleEndian)
      } else {
        block.view.setUint32(i * 8, pairs[i][0], littleEndian)
        block.view.setUint32(i * 8 + 4, pairs[i][1], littleEndian)
      }
    }
    return block.offset
  }

  function writeIfd (entries, nextIfdOffset = 0) {
    const ifd = alloc(2 + entries.length * 12 + 4)
    ifd.view.setUint16(0, entries.length, littleEndian)
    entries.forEach((e, i) => {
      const pos = 2 + i * 12
      ifd.view.setUint16(pos, e.tag, littleEndian)
      ifd.view.setUint16(pos + 2, e.type, littleEndian)
      ifd.view.setUint32(pos + 4, e.count, littleEndian)
      if (e.inlineBytes) {
        ifd.buf.set(e.inlineBytes, pos + 8)
      } else if (e.inlineShort !== undefined) {
        ifd.view.setUint16(pos + 8, e.inlineShort, littleEndian)
      } else if (e.inlineByte !== undefined) {
        ifd.buf[pos + 8] = e.inlineByte
      } else {
        ifd.view.setUint32(pos + 8, e.valueOrOffset, littleEndian)
      }
    })
    ifd.view.setUint32(2 + entries.length * 12, nextIfdOffset, littleEndian)
    return ifd.offset
  }

  function finish () {
    const out = new Uint8Array(length)
    let pos = 0
    for (const c of chunks) {
      out.set(c, pos)
      pos += c.byteLength
    }
    return out
  }

  return { setIfd0Offset, writeBytes, writeAscii, writeRationals, writeIfd, finish }
}

describe('tiff parser & orientation builder', () => {
  it('builds exact 26-byte MM orientation TIFF and parses it back cleanly', () => {
    const tiff = buildOrientationTiff(6)
    assert.equal(tiff.byteLength, 26)
    assert.deepEqual(
      Array.from(tiff),
      [
        0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08,
        0x00, 0x01,
        0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00
      ]
    )

    const parsed = parseTiff(tiff)
    assert.equal(parsed.valid, true)
    assert.equal(parsed.orientation, 6)
    assert.equal(parsed.hasNonOrientationTag, false)
    assert.equal(parsed.hasGpsEntries, false)
    assert.deepEqual(parsed.exif, {
      ifd0: { Orientation: 6 },
      exifIfd: {},
      gps: null
    })
    assert.equal(parsed.thumbnail, null)

    // Invalid orientation argument falls back to 1
    const fallback = buildOrientationTiff(99)
    assert.equal(parseTiff(fallback).orientation, 1)
  })

  for (const littleEndian of [true, false]) {
    const label = littleEndian ? 'little-endian (II)' : 'big-endian (MM)'
    it(`decodes IFD0, ExifIFD, negative S/W GPS, and IFD1 thumbnail in ${label}`, () => {
      const b = createTiffBuilder(littleEndian)

      const make = b.writeAscii('Fujifilm\0garbage')
      const makeOff = b.writeBytes(make.bytes)
      const model = b.writeAscii('X-T5')
      const modelOff = b.writeBytes(model.bytes)
      const software = b.writeAscii('Ver 2.00')
      const softwareOff = b.writeBytes(software.bytes)
      const dt = b.writeAscii('2026:11:10 09:15:00')
      const dtOff = b.writeBytes(dt.bytes)
      const artist = b.writeAscii('Jane Doe')
      const artistOff = b.writeBytes(artist.bytes)
      const copyright = b.writeAscii('(c) 2026 Jane')
      const copyrightOff = b.writeBytes(copyright.bytes)

      const dto = b.writeAscii('2026:11:10 09:14:58')
      const dtoOff = b.writeBytes(dto.bytes)
      const serial = b.writeAscii('SN-994812')
      const serialOff = b.writeBytes(serial.bytes)
      const lens = b.writeAscii('XF 35mm F1.4 R')
      const lensOff = b.writeBytes(lens.bytes)
      const userCommentBytes = new Uint8Array([
        0x41, 0x53, 0x43, 0x49, 0x49, 0x00, 0x00, 0x00,
        ...new TextEncoder().encode('Field note\0')
      ])
      const ucOff = b.writeBytes(userCommentBytes)

      const exifSubOffset = b.writeIfd([
        { tag: 0x9003, type: 2, count: dto.count, valueOrOffset: dtoOff },
        { tag: 0x9286, type: 7, count: userCommentBytes.byteLength, valueOrOffset: ucOff },
        { tag: 0xA431, type: 2, count: serial.count, valueOrOffset: serialOff },
        { tag: 0xA434, type: 2, count: lens.count, valueOrOffset: lensOff }
      ])

      // 33 deg 51 min 54 sec S = -33.865, 151 deg 12 min 36 sec W = -151.21
      const latOff = b.writeRationals([[33, 1], [51, 1], [54, 1]])
      const lonOff = b.writeRationals([[151, 1], [12, 1], [36, 1]])
      const altOff = b.writeRationals([[425, 10]]) // 42.5m below sea level
      const timeOff = b.writeRationals([[14, 1], [5, 1], [9, 1]])
      const dateStamp = b.writeAscii('2026:11:10')
      const dateOff = b.writeBytes(dateStamp.bytes)

      const gpsOffset = b.writeIfd([
        { tag: 0x0001, type: 2, count: 2, inlineBytes: new Uint8Array([0x53, 0x00, 0x00, 0x00]) }, // 'S\0'
        { tag: 0x0002, type: 5, count: 3, valueOrOffset: latOff },
        { tag: 0x0003, type: 2, count: 2, inlineBytes: new Uint8Array([0x57, 0x00, 0x00, 0x00]) }, // 'W\0'
        { tag: 0x0004, type: 5, count: 3, valueOrOffset: lonOff },
        { tag: 0x0005, type: 1, count: 1, inlineByte: 1 }, // below sea level
        { tag: 0x0006, type: 5, count: 1, valueOrOffset: altOff },
        { tag: 0x0007, type: 5, count: 3, valueOrOffset: timeOff },
        { tag: 0x001D, type: 2, count: dateStamp.count, valueOrOffset: dateOff }
      ])

      const thumbData = new Uint8Array([0xFF, 0xD8, 0xFF, 0xDB, 0x00, 0x04, 0x11, 0x22, 0xFF, 0xD9])
      const thumbOff = b.writeBytes(thumbData)
      const ifd1Offset = b.writeIfd([
        { tag: 0x0201, type: 4, count: 1, valueOrOffset: thumbOff },
        { tag: 0x0202, type: 4, count: 1, valueOrOffset: thumbData.byteLength }
      ])

      const ifd0Offset = b.writeIfd([
        { tag: 0x010F, type: 2, count: make.count, valueOrOffset: makeOff },
        { tag: 0x0110, type: 2, count: model.count, valueOrOffset: modelOff },
        { tag: 0x0112, type: 3, count: 1, inlineShort: 8 },
        { tag: 0x0131, type: 2, count: software.count, valueOrOffset: softwareOff },
        { tag: 0x0132, type: 2, count: dt.count, valueOrOffset: dtOff },
        { tag: 0x013B, type: 2, count: artist.count, valueOrOffset: artistOff },
        { tag: 0x8298, type: 2, count: copyright.count, valueOrOffset: copyrightOff },
        { tag: 0x8769, type: 4, count: 1, valueOrOffset: exifSubOffset },
        { tag: 0x8825, type: 4, count: 1, valueOrOffset: gpsOffset }
      ], ifd1Offset)

      b.setIfd0Offset(ifd0Offset)
      const tiff = b.finish()

      const res = parseTiff(tiff, 100)
      assert.equal(res.valid, true)
      assert.equal(res.orientation, 8)
      assert.equal(res.hasNonOrientationTag, true)
      assert.equal(res.hasGpsEntries, true)

      assert.deepEqual(res.exif.ifd0, {
        Make: 'Fujifilm',
        Model: 'X-T5',
        Orientation: 8,
        Software: 'Ver 2.00',
        DateTime: '2026:11:10 09:15:00',
        Artist: 'Jane Doe',
        Copyright: '(c) 2026 Jane'
      })

      assert.deepEqual(res.exif.exifIfd, {
        DateTimeOriginal: '2026:11:10 09:14:58',
        UserComment: 'Field note',
        BodySerialNumber: 'SN-994812',
        LensModel: 'XF 35mm F1.4 R'
      })

      assert.ok(Math.abs(res.exif.gps.lat - (-33.865)) < 1e-6)
      assert.ok(Math.abs(res.exif.gps.lon - (-151.21)) < 1e-6)
      assert.equal(res.exif.gps.altitude, -42.5)
      assert.equal(res.exif.gps.timestamp, '2026-11-10T14:05:09Z')

      assert.ok(res.thumbnail)
      assert.equal(res.thumbnail.format, 'jpeg')
      assert.equal(res.thumbnail.offset, 100 + thumbOff)
      assert.equal(res.thumbnail.byteLength, thumbData.byteLength)
      assert.deepEqual(Array.from(res.thumbnail.data), Array.from(thumbData))
    })
  }

  it('decodes UNICODE and plain ASCII UserComment variants and SRATIONAL divide-by-zero GPS safely', () => {
    const b = createTiffBuilder(true)

    // UTF-16LE "Hi" = 48 00 69 00 (plus trailing odd byte to test alignment guard)
    const unicodeComment = new Uint8Array([
      0x55, 0x4E, 0x49, 0x43, 0x4F, 0x44, 0x45, 0x00,
      0x48, 0x00, 0x69, 0x00, 0xFF
    ])
    const ucOff = b.writeBytes(unicodeComment)
    const exifOff = b.writeIfd([
      { tag: 0x9286, type: 7, count: unicodeComment.byteLength, valueOrOffset: ucOff }
    ])

    // Divide-by-zero in seconds rational + SRATIONAL (type 10) + zero denominator altitude
    const latOff = b.writeRationals([[45, 1], [30, 1], [99, 0]], true)
    const lonOff = b.writeRationals([[11, 1], [0, 1], [0, 0]], true)
    const altOff = b.writeRationals([[10, 0]])
    const gpsOff = b.writeIfd([
      { tag: 0x0001, type: 2, count: 2, inlineBytes: new Uint8Array([0x4E, 0, 0, 0]) },
      { tag: 0x0002, type: 10, count: 3, valueOrOffset: latOff },
      { tag: 0x0003, type: 2, count: 2, inlineBytes: new Uint8Array([0x45, 0, 0, 0]) },
      { tag: 0x0004, type: 10, count: 3, valueOrOffset: lonOff },
      { tag: 0x0006, type: 5, count: 1, valueOrOffset: altOff }
    ])

    const ifd0Off = b.writeIfd([
      { tag: 0x8769, type: 4, count: 1, valueOrOffset: exifOff },
      { tag: 0x8825, type: 4, count: 1, valueOrOffset: gpsOff }
    ])
    b.setIfd0Offset(ifd0Off)

    const res = parseTiff(b.finish())
    assert.equal(res.exif.exifIfd.UserComment, 'Hi')
    assert.equal(res.exif.gps.lat, 45.5)
    assert.equal(res.exif.gps.lon, 11)
    assert.equal(res.exif.gps.altitude, null)
    assert.equal(res.exif.gps.timestamp, null)
  })

  it('decodes MM UTF-16BE UserComment, ASCII type UserComment, and partial GPS timestamps', () => {
    const b = createTiffBuilder(false)
    const unicodeBe = new Uint8Array([
      0x55, 0x4E, 0x49, 0x43, 0x4F, 0x44, 0x45, 0x00,
      0x00, 0x4F, 0x00, 0x4B
    ])
    const ucOff = b.writeBytes(unicodeBe)
    const exifOff = b.writeIfd([
      { tag: 0x9286, type: 7, count: unicodeBe.byteLength, valueOrOffset: ucOff }
    ])
    const dateStamp = b.writeAscii('2026:12:01')
    const dateOff = b.writeBytes(dateStamp.bytes)
    const gpsOff = b.writeIfd([
      { tag: 0x001D, type: 2, count: dateStamp.count, valueOrOffset: dateOff }
    ])
    const ifd0Off = b.writeIfd([
      { tag: 0x8769, type: 4, count: 1, valueOrOffset: exifOff },
      { tag: 0x8825, type: 4, count: 1, valueOrOffset: gpsOff }
    ])
    b.setIfd0Offset(ifd0Off)

    const res = parseTiff(b.finish())
    assert.equal(res.exif.exifIfd.UserComment, 'OK')
    assert.equal(res.exif.gps, null)
    assert.equal(res.hasGpsEntries, true)

    // Plain ASCII type 2 UserComment and raw fallback UserComment + time-only GPS
    const b2 = createTiffBuilder(true)
    const rawComment = new TextEncoder().encode('RAW_COMMENT_NO_PREFIX')
    const rawOff = b2.writeBytes(rawComment)
    const exif2 = b2.writeIfd([
      { tag: 0x9286, type: 7, count: rawComment.byteLength, valueOrOffset: rawOff }
    ])
    const latOff = b2.writeRationals([[0, 1], [0, 1], [0, 1]])
    const lonOff = b2.writeRationals([[0, 1], [0, 1], [0, 1]])
    const timeOff = b2.writeRationals([[8, 1], [30, 1], [0, 1]])
    const gps2 = b2.writeIfd([
      { tag: 0x0001, type: 2, count: 2, inlineBytes: new Uint8Array([0x53, 0, 0, 0]) },
      { tag: 0x0002, type: 5, count: 3, valueOrOffset: latOff },
      { tag: 0x0003, type: 2, count: 2, inlineBytes: new Uint8Array([0x57, 0, 0, 0]) },
      { tag: 0x0004, type: 5, count: 3, valueOrOffset: lonOff },
      { tag: 0x0007, type: 5, count: 3, valueOrOffset: timeOff }
    ])
    const ifd02 = b2.writeIfd([
      { tag: 0x0112, type: 1, count: 1, inlineByte: 3 },
      { tag: 0x8769, type: 4, count: 1, valueOrOffset: exif2 },
      { tag: 0x8825, type: 4, count: 1, valueOrOffset: gps2 }
    ])
    b2.setIfd0Offset(ifd02)
    const res2 = parseTiff(b2.finish())
    assert.equal(res2.orientation, 3)
    assert.equal(res2.exif.exifIfd.UserComment, 'RAW_COMMENT_NO_PREFIX')
    assert.equal(Object.is(res2.exif.gps.lat, 0), true)
    assert.equal(Object.is(res2.exif.gps.lon, 0), true)
    assert.equal(res2.exif.gps.timestamp, '08:30:00Z')
  })

  it('resists cyclic IFD pointers, >512 entry caps, out-of-bounds offsets, and non-JPEG IFD1 slices', () => {
    // Cyclic IFD0 -> IFD0 and ExifOffset -> IFD0
    const cyclic = new Uint8Array(26)
    cyclic.set([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00]) // II, 42, IFD0 at 8
    const view = new DataView(cyclic.buffer)
    view.setUint16(8, 1, true) // 1 entry
    view.setUint16(10, 0x8769, true) // ExifOffset
    view.setUint16(12, 4, true) // LONG
    view.setUint32(14, 1, true) // count 1
    view.setUint32(18, 8, true) // points back to offset 8!
    view.setUint32(22, 8, true) // nextIFD also points back to offset 8!

    const res = parseTiff(cyclic)
    assert.equal(res.valid, true)
    assert.equal(res.thumbnail, null)

    // >512 entry cap + truncated entry table + bogus types/offsets
    const hugeCount = new Uint8Array(40)
    hugeCount.set([0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08])
    const hv = new DataView(hugeCount.buffer)
    hv.setUint16(8, 5000, false) // claims 5000 entries (>512 cap, truncated at 40 bytes)
    hv.setUint16(10, 0x010F, false)
    hv.setUint16(12, 99, false) // unknown type 99
    hv.setUint32(14, 1, false)
    hv.setUint32(18, 0, false)
    // 2nd entry with out-of-bounds offset
    hv.setUint16(22, 0x0110, false)
    hv.setUint16(24, 2, false)
    hv.setUint32(26, 20, false)
    hv.setUint32(30, 99999, false)
    const hugeRes = parseTiff(hugeCount)
    assert.equal(hugeRes.valid, true)
    assert.equal(hugeRes.hasNonOrientationTag, true)

    // Non-JPEG IFD1 slice (does not start with FF D8) is rejected
    const b = createTiffBuilder(true)
    const fakeThumbOff = b.writeBytes(new Uint8Array([0x00, 0x00, 0x11, 0x22]))
    const ifd1 = b.writeIfd([
      { tag: 0x0201, type: 4, count: 1, valueOrOffset: fakeThumbOff },
      { tag: 0x0202, type: 4, count: 1, valueOrOffset: 4 }
    ])
    const ifd0 = b.writeIfd([], ifd1)
    b.setIfd0Offset(ifd0)
    assert.equal(parseTiff(b.finish()).thumbnail, null)

    // Invalid headers
    assert.equal(parseTiff(new Uint8Array([1, 2, 3])).valid, false)
    assert.equal(parseTiff(new Uint8Array([0x00, 0x00, 0x00, 0x2A, 0, 0, 0, 8])).valid, false)
    assert.equal(parseTiff(new Uint8Array([0x4D, 0x4D, 0x00, 0x99, 0, 0, 0, 8])).valid, false)
  })
})
