import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  crc32,
  detectFormat,
  inspect,
  inspectAsync,
  scrub,
  verifyClean
} from '../src/index.js'
import { concatBytes } from '../src/detect.js'
import { parseTiff } from '../src/tiff.js'
import { PNG_SIGNATURE } from '../src/png.js'

/**
 * Deterministic xorshift32 PRNG for reproducible fuzzing.
 */
function createPrng (seed = 0xC0D1966) {
  let state = seed >>> 0
  return {
    nextUint32 () {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return state >>> 0
    },
    nextByte () {
      return this.nextUint32() & 0xFF
    },
    nextInt (maxExclusive) {
      return maxExclusive <= 0 ? 0 : this.nextUint32() % maxExclusive
    },
    bytes (len) {
      const out = new Uint8Array(len)
      for (let i = 0; i < len; i++) out[i] = this.nextByte()
      return out
    }
  }
}

function makePngChunk (type, data) {
  const out = new Uint8Array(12 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.byteLength, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false)
  return out
}

function makeJpegSeg (marker, payload) {
  const out = new Uint8Array(4 + payload.byteLength)
  out[0] = 0xFF
  out[1] = marker
  new DataView(out.buffer).setUint16(2, payload.byteLength + 2, false)
  out.set(payload, 4)
  return out
}

function makeRiffChunk (fourcc, payload) {
  const pad = payload.byteLength & 1
  const out = new Uint8Array(8 + payload.byteLength + pad)
  for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i)
  new DataView(out.buffer).setUint32(4, payload.byteLength, true)
  out.set(payload, 8)
  return out
}

/**
 * Build a rich big-endian TIFF containing IFD0, ExifIFD, GPSInfo, and an IFD1 JPEG thumbnail.
 */
function buildFullForensicTiff () {
  const thumb = new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9])
  // Layout:
  // 0..7:   MM header -> IFD0 at 8
  // 8..49:  IFD0 (3 entries: Orientation=4, ExifOffset=50, GPSInfo=68, nextIFD=126) -> 2 + 36 + 4 = 42B (8..49)
  // 50..67: ExifIFD (1 entry: UserComment at 156, nextIFD=0) -> 2 + 12 + 4 = 18B (50..67)
  // 68..125: GPSInfo (4 entries: Lat, Lon, TimeStamp, DateStamp, nextIFD=0) -> 2 + 48 + 4 = 54B (68..121), pad 4B
  // 126..155: IFD1 (2 entries: 0x0201=240, 0x0202=4, nextIFD=0) -> 2 + 24 + 4 = 30B (126..155)
  // 156..171: UserComment (8 zero bytes + "ZeroEnc\0" = 16B)
  // 172..195: GPSLatitude 3 RATIONALs (24B)
  // 196..219: GPSLongitude 3 RATIONALs (24B)
  // 220..243: GPSTimeStamp 3 RATIONALs with fractional seconds (24B)
  // 244..255: GPSDateStamp "2026-12-20\0" (11B + 1B)
  // 256..259: JPEG thumbnail FF D8 FF D9
  const buf = new Uint8Array(260)
  const view = new DataView(buf.buffer)
  buf.set([0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08], 0)

  // IFD0 at 8
  view.setUint16(8, 3, false)
  // Entry 0: Orientation = 4
  view.setUint16(10, 0x0112, false)
  view.setUint16(12, 3, false)
  view.setUint32(14, 1, false)
  view.setUint16(18, 4, false)
  // Entry 1: ExifOffset = 50
  view.setUint16(22, 0x8769, false)
  view.setUint16(24, 4, false)
  view.setUint32(26, 1, false)
  view.setUint32(30, 50, false)
  // Entry 2: GPSInfo = 68
  view.setUint16(34, 0x8825, false)
  view.setUint16(36, 4, false)
  view.setUint32(38, 1, false)
  view.setUint32(42, 68, false)
  // nextIFD = 126
  view.setUint32(46, 126, false)

  // ExifIFD at 50
  view.setUint16(50, 1, false)
  view.setUint16(52, 0x9286, false)
  view.setUint16(54, 7, false)
  view.setUint32(56, 16, false)
  view.setUint32(60, 156, false)
  view.setUint32(64, 0, false)

  // GPSInfo at 68
  view.setUint16(68, 4, false)
  // GPSLatitude = 172
  view.setUint16(70, 0x0002, false)
  view.setUint16(72, 5, false)
  view.setUint32(74, 3, false)
  view.setUint32(78, 172, false)
  // GPSLongitude = 196
  view.setUint16(82, 0x0004, false)
  view.setUint16(84, 5, false)
  view.setUint32(86, 3, false)
  view.setUint32(90, 196, false)
  // GPSTimeStamp = 220
  view.setUint16(94, 0x0007, false)
  view.setUint16(96, 5, false)
  view.setUint32(98, 3, false)
  view.setUint32(102, 220, false)
  // GPSDateStamp = 244 (non-colon date string to exercise raw date branch)
  view.setUint16(106, 0x001D, false)
  view.setUint16(108, 2, false)
  view.setUint32(110, 11, false)
  view.setUint32(114, 244, false)
  view.setUint32(118, 0, false)

  // IFD1 at 126
  view.setUint16(126, 2, false)
  view.setUint16(128, 0x0201, false)
  view.setUint16(130, 4, false)
  view.setUint32(132, 1, false)
  view.setUint32(136, 256, false)
  view.setUint16(140, 0x0202, false)
  view.setUint16(142, 4, false)
  view.setUint32(144, 1, false)
  view.setUint32(148, 4, false)
  view.setUint32(152, 0, false)

  // UserComment with 8 zero-byte undefined charset prefix at 156
  buf.set(new TextEncoder().encode('ZeroEnc\0'), 164)

  // Lat: 48 deg 12 min 0 sec
  view.setUint32(172, 48, false); view.setUint32(176, 1, false)
  view.setUint32(180, 12, false); view.setUint32(184, 1, false)
  view.setUint32(188, 0, false); view.setUint32(192, 1, false)

  // Lon: 16 deg 22 min 0 sec
  view.setUint32(196, 16, false); view.setUint32(200, 1, false)
  view.setUint32(204, 22, false); view.setUint32(208, 1, false)
  view.setUint32(212, 0, false); view.setUint32(216, 1, false)

  // Time: 10:20:30.25 -> 3025 / 100
  view.setUint32(220, 10, false); view.setUint32(224, 1, false)
  view.setUint32(228, 20, false); view.setUint32(232, 1, false)
  view.setUint32(236, 3025, false); view.setUint32(240, 100, false)

  buf.set(new TextEncoder().encode('2026-12-20\0'), 244)
  buf.set(thumb, 256)
  return buf
}

describe('Adversarial Edge Cases & 1,000+ Iteration Fuzz Suite', () => {
  it('extracts GPS, IFD1 thumbnails, and zero-prefix UserComment across JPEG, PNG, and WebP containers', () => {
    const tiff = buildFullForensicTiff()

    // 1. JPEG with clean 16B JFIF, standalone TEM, full EXIF, and truncated SOS at EOF
    const cleanJfif = makeJpegSeg(0xE0, new Uint8Array([
      0x4A, 0x46, 0x49, 0x46, 0x00,
      0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00
    ]))
    const jpeg = concatBytes([
      new Uint8Array([0xFF, 0xD8, 0xFF, 0x01]),
      cleanJfif,
      makeJpegSeg(0xE1, concatBytes([new TextEncoder().encode('Exif\0\0'), tiff])),
      makeJpegSeg(0xDA, new Uint8Array([1, 1, 0, 0, 63, 0])),
      new Uint8Array([0x11, 0x22, 0x33]) // SOS reaches EOF without EOI
    ])
    const jRep = inspect(jpeg)
    assert.equal(jRep.exif.exifIfd.UserComment, 'ZeroEnc')
    assert.equal(jRep.exif.gps.timestamp, '2026-12-20T10:20:30.25Z')
    assert.ok(jRep.thumbnail)
    assert.deepEqual(Array.from(jRep.thumbnail.data), [0xFF, 0xD8, 0xFF, 0xD9])
    assert.ok(jRep.leakFlags.includes('gps'))
    assert.ok(jRep.leakFlags.includes('ghost-thumb'))
    const jScrub = scrub(jpeg)
    assert.equal(jScrub.orientationPreserved, 4)

    // 2. PNG with full EXIF (GPS + IFD1 thumbnail)
    const png = concatBytes([
      PNG_SIGNATURE,
      makePngChunk('IHDR', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
      makePngChunk('eXIf', tiff),
      makePngChunk('IEND', new Uint8Array(0))
    ])
    const pRep = inspect(png)
    assert.ok(pRep.thumbnail)
    assert.ok(pRep.leakFlags.includes('gps'))
    assert.ok(pRep.leakFlags.includes('ghost-thumb'))
    const pScrub = scrub(png)
    assert.deepEqual(verifyClean(pScrub.data), { clean: true, violations: [] })

    // 3. WebP with full EXIF (GPS + IFD1 thumbnail) AND an odd-length final VP8 chunk missing its EOF pad byte
    const vp8x = makeRiffChunk('VP8X', new Uint8Array([0x08, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
    const exifChunk = makeRiffChunk('EXIF', tiff)
    const unpaddedOddVp8 = new Uint8Array([
      0x56, 0x50, 0x38, 0x20, // 'VP8 '
      0x03, 0x00, 0x00, 0x00, // odd size = 3, intentionally missing 1-byte pad at EOF!
      0xAA, 0xBB, 0xCC
    ])
    const body = concatBytes([vp8x, exifChunk, unpaddedOddVp8])
    const webpHeader = new Uint8Array(12)
    webpHeader.set([0x52, 0x49, 0x46, 0x46], 0)
    new DataView(webpHeader.buffer).setUint32(4, 4 + body.byteLength, true)
    webpHeader.set([0x57, 0x45, 0x42, 0x50], 8)
    const webp = concatBytes([webpHeader, body])

    const wRep = inspect(webp)
    assert.ok(wRep.thumbnail)
    assert.ok(wRep.leakFlags.includes('gps'))
    assert.ok(wRep.leakFlags.includes('ghost-thumb'))
    const wScrub = scrub(webp)
    assert.equal(wScrub.orientationPreserved, 4)
    assert.deepEqual(verifyClean(wScrub.data), { clean: true, violations: [] })
  })

  it('handles malformed TIFF tag types, ASCII UserComment, and out-of-range GPS degrees (>90) safely', () => {
    // Build II TIFF with:
    // - Orientation as ASCII type 2 (invalid uint type -> null)
    // - ExifIFD with type 2 ASCII UserComment
    // - GPSInfo with out-of-range latitude (95 deg > 90) and invalid altitude type (LONG instead of RATIONAL)
    const buf = new Uint8Array(180)
    const view = new DataView(buf.buffer)
    buf.set([0x49, 0x49, 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00], 0)

    // IFD0 at 8: 3 entries
    view.setUint16(8, 3, true)
    view.setUint16(10, 0x0112, true); view.setUint16(12, 2, true); view.setUint32(14, 1, true); view.setUint32(18, 6, true)
    view.setUint16(22, 0x8769, true); view.setUint16(24, 4, true); view.setUint32(26, 1, true); view.setUint32(30, 50, true)
    view.setUint16(34, 0x8825, true); view.setUint16(36, 4, true); view.setUint32(38, 1, true); view.setUint32(42, 70, true)
    view.setUint32(46, 0, true)

    // ExifIFD at 50: 1 entry (UserComment type 2 ASCII inline "Hi\0")
    view.setUint16(50, 1, true)
    view.setUint16(52, 0x9286, true); view.setUint16(54, 2, true); view.setUint32(56, 3, true)
    buf.set([0x48, 0x69, 0x00, 0x00], 60)
    view.setUint32(64, 0, true)

    // GPSInfo at 70: 3 entries (Lat at 120, Lon at 144, Altitude with invalid type 4 LONG)
    view.setUint16(70, 3, true)
    view.setUint16(72, 0x0002, true); view.setUint16(74, 5, true); view.setUint32(76, 3, true); view.setUint32(80, 120, true)
    view.setUint16(84, 0x0004, true); view.setUint16(86, 5, true); view.setUint32(88, 3, true); view.setUint32(92, 144, true)
    view.setUint16(96, 0x0006, true); view.setUint16(98, 4, true); view.setUint32(100, 1, true); view.setUint32(104, 100, true)
    view.setUint32(108, 0, true)

    // Lat = 95 deg (> 90 -> invalid!)
    view.setUint32(120, 95, true); view.setUint32(124, 1, true)
    view.setUint32(128, 0, true); view.setUint32(132, 1, true)
    view.setUint32(136, 0, true); view.setUint32(140, 1, true)
    // Lon = 10 deg
    view.setUint32(144, 10, true); view.setUint32(148, 1, true)
    view.setUint32(152, 0, true); view.setUint32(156, 1, true)
    view.setUint32(160, 0, true); view.setUint32(164, 1, true)

    const res = parseTiff(buf)
    assert.equal(res.orientation, null)
    assert.equal(res.exif.exifIfd.UserComment, 'Hi')
    assert.equal(res.exif.gps, null)

    // Also test GPSLatitude with count < 3 (invalid rational triple)
    view.setUint32(76, 1, true)
    assert.equal(parseTiff(buf).exif.gps, null)
  })

  it('survives 1,200 random and structure-mutated Uint8Array buffers with zero uncaught exceptions', async () => {
    const rng = createPrng(0x20261226)
    const tiffSeed = buildFullForensicTiff()

    const jpegSeed = concatBytes([
      new Uint8Array([0xFF, 0xD8]),
      makeJpegSeg(0xE0, new Uint8Array([0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 9, 9, 9])),
      makeJpegSeg(0xE1, concatBytes([new TextEncoder().encode('Exif\0\0'), tiffSeed])),
      makeJpegSeg(0xE2, concatBytes([new TextEncoder().encode('ICC_PROFILE\0'), new Uint8Array([1, 1, 2, 3])])),
      makeJpegSeg(0xFE, new TextEncoder().encode('Steps: 10')),
      makeJpegSeg(0xDA, new Uint8Array([1, 1, 0, 0, 63, 0])),
      new Uint8Array([0xFF, 0x00, 0x12, 0xFF, 0xD0, 0x34, 0xFF, 0xD9, 0x99])
    ])

    const pngSeed = concatBytes([
      PNG_SIGNATURE,
      makePngChunk('IHDR', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
      makePngChunk('sRGB', new Uint8Array([0])),
      makePngChunk('eXIf', tiffSeed),
      makePngChunk('tEXt', new TextEncoder().encode('Comment\0hello')),
      makePngChunk('zTXt', new Uint8Array([0x61, 0x00, 0x00, 0x78, 0x9C, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01])),
      makePngChunk('iTXt', new TextEncoder().encode('prompt\0\x00\x00\0\0test')),
      makePngChunk('IDAT', new Uint8Array([1, 2, 3, 4])),
      makePngChunk('IEND', new Uint8Array(0))
    ])

    const vp8x = makeRiffChunk('VP8X', new Uint8Array([0x3C, 0, 0, 0, 1, 0, 0, 1, 0, 0]))
    const iccp = makeRiffChunk('ICCP', new Uint8Array([1, 2, 3]))
    const exif = makeRiffChunk('EXIF', tiffSeed)
    const xmp = makeRiffChunk('XMP ', new TextEncoder().encode('<x:xmpmeta/>'))
    const vp8 = makeRiffChunk('VP8 ', new Uint8Array([0, 1, 2, 3]))
    const webpBody = concatBytes([vp8x, iccp, vp8, exif, xmp])
    const webpHdr = new Uint8Array(12)
    webpHdr.set([0x52, 0x49, 0x46, 0x46], 0)
    new DataView(webpHdr.buffer).setUint32(4, 4 + webpBody.byteLength, true)
    webpHdr.set([0x57, 0x45, 0x42, 0x50], 8)
    const webpSeed = concatBytes([webpHdr, webpBody])

    const seeds = [jpegSeed, pngSeed, webpSeed]

    for (let i = 0; i < 1200; i++) {
      let candidate
      const mode = i % 4
      if (mode === 0) {
        // Pure random bytes (0..512 B)
        candidate = rng.bytes(rng.nextInt(513))
      } else {
        // Mutated or truncated container from valid seed
        const base = seeds[(i >> 2) % seeds.length]
        const cutLen = i % 8 === 1
          ? rng.nextInt(base.byteLength + 1)
          : base.byteLength
        candidate = base.slice(0, cutLen)
        const mutations = 1 + rng.nextInt(8)
        for (let m = 0; m < mutations && candidate.byteLength > 0; m++) {
          // Keep magic header intact half the time to stress deep parser paths
          const minIdx = (m % 2 === 0 && candidate.byteLength > 12) ? 12 : 0
          const pos = minIdx + rng.nextInt(candidate.byteLength - minIdx)
          candidate[pos] = rng.nextByte()
        }
      }

      const sum = crc32(candidate)
      assert.equal(typeof sum, 'number')

      const fmt = detectFormat(candidate)
      const rep = inspect(candidate)
      assert.equal(rep.format, fmt)

      const asyncRep = await inspectAsync(candidate)
      assert.equal(asyncRep.format, fmt)

      const gate = verifyClean(candidate)
      assert.equal(typeof gate.clean, 'boolean')

      // Also fuzz standalone TIFF parser directly
      parseTiff(candidate)

      if (fmt === 'unknown') {
        assert.throws(() => scrub(candidate), TypeError)
      } else {
        const scrubbed = scrub(candidate, {
          preserveOrientation: (i & 1) === 0,
          preserveColorProfile: (i & 2) === 0
        })
        assert.equal(scrubbed.format, fmt)
        assert.ok(scrubbed.data instanceof Uint8Array)
        assert.ok(scrubbed.removedBytes >= 0)
      }
    }
  })
})
