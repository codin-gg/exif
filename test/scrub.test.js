import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import {
  crc32,
  detectFormat,
  inspect,
  inspectAsync,
  scrub,
  verifyClean
} from '../src/index.js'
import { concatBytes } from '../src/detect.js'
import { PNG_SIGNATURE } from '../src/png.js'

function makeRiffChunk (fourcc, payload) {
  const pad = payload.byteLength & 1
  const out = new Uint8Array(8 + payload.byteLength + pad)
  const view = new DataView(out.buffer)
  for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i)
  view.setUint32(4, payload.byteLength, true)
  out.set(payload, 8)
  return out
}

function makeWebpContainer (chunks, trailing = null) {
  const body = concatBytes(chunks)
  const header = new Uint8Array(12)
  header.set([0x52, 0x49, 0x46, 0x46], 0)
  new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true)
  header.set([0x57, 0x45, 0x42, 0x50], 8)
  return trailing ? concatBytes([header, body, trailing]) : concatBytes([header, body])
}

function makeJpegSeg (marker, payload) {
  const out = new Uint8Array(4 + payload.byteLength)
  out[0] = 0xFF
  out[1] = marker
  new DataView(out.buffer).setUint16(2, payload.byteLength + 2, false)
  out.set(payload, 4)
  return out
}

function makeRichTiffWithOrientation (orientation) {
  // Big-endian TIFF with Make ("Sony\0") + Orientation (orientation)
  const makeBytes = new Uint8Array([0x53, 0x6F, 0x6E, 0x79, 0x00, 0x00]) // 6 bytes at offset 38
  const buf = new Uint8Array(44)
  const view = new DataView(buf.buffer)
  buf.set([0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08], 0)
  view.setUint16(8, 2, false) // 2 entries
  // Entry 0: Make (0x010F), ASCII (2), count 5, offset 38
  view.setUint16(10, 0x010F, false)
  view.setUint16(12, 2, false)
  view.setUint32(14, 5, false)
  view.setUint32(18, 38, false)
  // Entry 1: Orientation (0x0112), SHORT (3), count 1, inline value
  view.setUint16(22, 0x0112, false)
  view.setUint16(24, 3, false)
  view.setUint32(26, 1, false)
  view.setUint16(30, orientation, false)
  view.setUint32(34, 0, false) // nextIFD = 0
  buf.set(makeBytes, 38)
  return buf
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

describe('Frozen v1.0.0 Public ABI: scrub() & verifyClean()', () => {
  it('throws TypeError("Unsupported image format") on unknown input and verifies unknown as unclean', () => {
    const unknown = new Uint8Array([0x00, 0x01, 0x02, 0x03])
    assert.equal(detectFormat(unknown), 'unknown')
    assert.equal(inspect(unknown).format, 'unknown')
    assert.throws(
      () => scrub(unknown),
      { name: 'TypeError', message: 'Unsupported image format' }
    )
    const gate = verifyClean(unknown)
    assert.equal(gate.clean, false)
    assert.ok(gate.violations[0].includes('unknown'))
  })

  it('losslessly scrubs JPEG while preserving SOS entropy + ICC_PROFILE byte-for-byte and re-injecting 36B APP1', async () => {
    const soi = new Uint8Array([0xFF, 0xD8])
    const jfifWithThumb = makeJpegSeg(0xE0, new Uint8Array([
      0x4A, 0x46, 0x49, 0x46, 0x00,
      0x01, 0x02, 0x01, 0x01, 0x2C, 0x01, 0x2C,
      0x01, 0x01,
      0xFF, 0x00, 0x80 // 1x1 RGB thumbnail
    ]))
    const jfxx = makeJpegSeg(0xE0, new TextEncoder().encode('JFXX\0\x10'))
    const exifSeg = makeJpegSeg(
      0xE1,
      concatBytes([new TextEncoder().encode('Exif\0\0'), makeRichTiffWithOrientation(6)])
    )
    const xmpSeg = makeJpegSeg(
      0xE1,
      concatBytes([
        new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0'),
        new TextEncoder().encode('<x:xmpmeta>secret</x:xmpmeta>')
      ])
    )
    const iccPayload = concatBytes([
      new TextEncoder().encode('ICC_PROFILE\0'),
      new Uint8Array([1, 1, 0x10, 0x20, 0x30, 0x40, 0x50])
    ])
    const iccSeg = makeJpegSeg(0xE2, iccPayload)
    const mpfSeg = makeJpegSeg(0xE2, new TextEncoder().encode('MPF\0\x00\x00'))
    const iptcSeg = makeJpegSeg(0xED, new TextEncoder().encode('Photoshop 3.0\0'))
    const adobeSeg = makeJpegSeg(0xEE, new TextEncoder().encode('Adobe\0\x64'))
    const comSeg = makeJpegSeg(0xFE, new TextEncoder().encode('Shot on iPhone'))
    const dqtSeg = makeJpegSeg(0xDB, new Uint8Array([0, 1, 2, 3, 4]))
    const sof0Seg = makeJpegSeg(0xC0, new Uint8Array([8, 0, 8, 0, 8, 1, 1, 0x11, 0]))
    const dhtSeg = makeJpegSeg(0xC4, new Uint8Array([0, 1, 2, 3]))
    const sosBytes = concatBytes([
      makeJpegSeg(0xDA, new Uint8Array([1, 1, 0, 0, 63, 0])),
      new Uint8Array([0xA5, 0xFF, 0x00, 0x5A, 0xFF, 0xD1, 0x7E])
    ])
    const eoi = new Uint8Array([0xFF, 0xD9])
    const trailing = new TextEncoder().encode('MOTION_PHOTO_MP4_STREAM')

    const dirtyJpeg = concatBytes([
      soi, jfifWithThumb, jfxx, exifSeg, xmpSeg, iccSeg, mpfSeg,
      iptcSeg, adobeSeg, comSeg, dqtSeg, sof0Seg, dhtSeg, sosBytes, eoi, trailing
    ])

    assert.equal(verifyClean(dirtyJpeg).clean, false)
    assert.equal((await inspectAsync(dirtyJpeg)).format, 'jpeg')

    const res = scrub(dirtyJpeg.buffer) // test ArrayBuffer input
    assert.equal(res.format, 'jpeg')
    assert.equal(res.orientationPreserved, 6)
    assert.equal(res.colorProfilePreserved, true)
    assert.equal(res.beforeBytes, dirtyJpeg.byteLength)
    assert.equal(res.afterBytes, res.data.byteLength)
    assert.equal(res.removedBytes, dirtyJpeg.byteLength - res.data.byteLength)
    assert.ok(res.removedBytes > 0)

    // Verify clean gate passes with default allowOrientationOnly: true
    assert.deepEqual(verifyClean(res.data), { clean: true, violations: [] })
    // And fails when allowOrientationOnly: false
    const strictGate = verifyClean(res.data, { allowOrientationOnly: false })
    assert.equal(strictGate.clean, false)

    // Inspect output & verify byte-identical SOS entropy bitstream, ICC_PROFILE, and 16B JFIF + 36B APP1
    const afterRep = inspect(res.data)
    assert.equal(afterRep.orientation, 6)
    assert.equal(afterRep.hasColorProfile, true)
    assert.equal(afterRep.trailingData, null)

    const jfifInfo = afterRep.segments.find((s) => s.kind === 'APP0:JFIF')
    assert.equal(jfifInfo.length, 18) // 2B marker + 16B clean JFIF

    const app1Info = afterRep.segments.find((s) => s.kind === 'APP1:EXIF')
    assert.equal(app1Info.offset, 2 + 18) // right after SOI + clean APP0!
    assert.equal(app1Info.length, 36)

    const iccAfter = afterRep.segments.find((s) => s.kind === 'APP2:ICC')
    assert.deepEqual(
      res.data.subarray(iccAfter.offset, iccAfter.offset + iccAfter.length),
      iccSeg
    )

    const sosAfter = afterRep.segments.find((s) => s.kind === 'SOS')
    assert.deepEqual(
      res.data.subarray(sosAfter.offset, sosAfter.offset + sosAfter.length),
      sosBytes
    )

    // Scrubbing without JFIF inserts 36B APP1 immediately after SOI (offset 2), and drops ICC when preserveColorProfile: false
    const noJfifJpeg = concatBytes([soi, exifSeg, iccSeg, sosBytes, eoi])
    const noColorNoOri = scrub(noJfifJpeg, { preserveOrientation: false, preserveColorProfile: false })
    assert.equal(noColorNoOri.orientationPreserved, null)
    assert.equal(noColorNoOri.colorProfilePreserved, false)
    assert.deepEqual(verifyClean(noColorNoOri.data, { allowOrientationOnly: false }), {
      clean: true,
      violations: []
    })

    const noJfifWithOri = scrub(noJfifJpeg, { preserveOrientation: true })
    const app1Direct = inspect(noJfifWithOri.data).segments.find((s) => s.kind === 'APP1:EXIF')
    assert.equal(app1Direct.offset, 2)

    // Orientation = 1 does NOT re-inject an APP1 segment
    const ori1Jpeg = concatBytes([
      soi,
      makeJpegSeg(0xE1, concatBytes([new TextEncoder().encode('Exif\0\0'), makeRichTiffWithOrientation(1)])),
      sosBytes,
      eoi
    ])
    const ori1Res = scrub(ori1Jpeg)
    assert.equal(ori1Res.orientationPreserved, null)
    assert.deepEqual(verifyClean(ori1Res.data, { allowOrientationOnly: false }), {
      clean: true,
      violations: []
    })
  })

  it('losslessly scrubs PNG while keeping IDAT/APNG/iCCP byte-identical and emitting 38B eXIf after IHDR', () => {
    const ihdr = makePngChunk('IHDR', new Uint8Array([0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]))
    const iccp = makePngChunk(
      'iCCP',
      concatBytes([
        new TextEncoder().encode('Display P3\0'),
        new Uint8Array([0]),
        new Uint8Array(deflateSync(Buffer.from('FAKE_ICC_BYTES')))
      ])
    )
    const exif = makePngChunk('eXIf', makeRichTiffWithOrientation(8))
    const text = makePngChunk('tEXt', new TextEncoder().encode('prompt\0cyberpunk city'))
    const time = makePngChunk('tIME', new Uint8Array([0x07, 0xEA, 11, 20, 12, 0, 0]))
    const dsig = makePngChunk('dSIG', new Uint8Array([1, 2, 3, 4]))
    const actl = makePngChunk('acTL', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 0]))
    const idat = makePngChunk('IDAT', new Uint8Array([0x78, 0x9C, 0x63, 0x60, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]))
    const iend = makePngChunk('IEND', new Uint8Array(0))
    const trailing = new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF])

    const dirtyPng = concatBytes([
      PNG_SIGNATURE, ihdr, iccp, exif, text, time, dsig, actl, idat, iend, trailing
    ])

    const res = scrub(dirtyPng)
    assert.equal(res.format, 'png')
    assert.equal(res.orientationPreserved, 8)
    assert.equal(res.colorProfilePreserved, true)
    assert.deepEqual(verifyClean(res.data), { clean: true, violations: [] })

    const afterRep = inspect(res.data)
    assert.equal(afterRep.orientation, 8)
    assert.equal(afterRep.segments[0].kind, 'IHDR')
    assert.equal(afterRep.segments[1].kind, 'eXIf')
    assert.equal(afterRep.segments[1].length, 38)

    // Verify eXIf CRC32 integrity
    const exifSlice = res.data.subarray(afterRep.segments[1].offset, afterRep.segments[1].offset + 38)
    const expectedCrc = crc32(exifSlice.subarray(4, 34))
    const actualCrc = new DataView(exifSlice.buffer, exifSlice.byteOffset, 38).getUint32(34, false)
    assert.equal(actualCrc, expectedCrc)

    // Verify IDAT & iCCP byte-for-byte preservation
    const iccpSeg = afterRep.segments.find((s) => s.kind === 'iCCP')
    assert.deepEqual(res.data.subarray(iccpSeg.offset, iccpSeg.offset + iccpSeg.length), iccp)
    const idatSeg = afterRep.segments.find((s) => s.kind === 'IDAT')
    assert.deepEqual(res.data.subarray(idatSeg.offset, idatSeg.offset + idatSeg.length), idat)

    // Drop color profile & orientation when requested
    const stripped = scrub(dirtyPng, { preserveOrientation: false, preserveColorProfile: false })
    assert.equal(stripped.orientationPreserved, null)
    assert.equal(stripped.colorProfilePreserved, false)
    assert.equal(inspect(stripped.data).hasColorProfile, false)
    assert.deepEqual(verifyClean(stripped.data, { allowOrientationOnly: false }), {
      clean: true,
      violations: []
    })
  })

  it('losslessly scrubs WebP, rewrites VP8X flags & riffSize, preserves canvas bytes 4..9 and VP8 bitstream', () => {
    // VP8X flags: ICCP(0x20) | ALPHA(0x10) | EXIF(0x08) | XMP(0x04) = 0x3C
    const canvasBytes = [0x9F, 0x07, 0x00, 0x37, 0x04, 0x00] // 1952 x 1080
    const vp8x = makeRiffChunk('VP8X', new Uint8Array([0x3C, 0, 0, 0, ...canvasBytes]))
    const iccp = makeRiffChunk('ICCP', new Uint8Array([0x11, 0x22, 0x33, 0x44, 0x55]))
    const alph = makeRiffChunk('ALPH', new Uint8Array([0x01, 0x02, 0x03]))
    const vp8 = makeRiffChunk('VP8 ', new Uint8Array([0x9D, 0x01, 0x2A, 0x10, 0x00, 0x10, 0x00, 0xFE]))
    const exif = makeRiffChunk('EXIF', makeRichTiffWithOrientation(7))
    const xmp = makeRiffChunk('XMP ', new TextEncoder().encode('<x:xmpmeta>gps</x:xmpmeta>'))
    const trailing = new Uint8Array([1, 2, 3, 4, 5])

    const dirtyWebp = makeWebpContainer([vp8x, iccp, alph, vp8, exif, xmp], trailing)
    const res = scrub(dirtyWebp, null) // also exercises null options fallback
    assert.equal(res.format, 'webp')
    assert.equal(res.orientationPreserved, 7)
    assert.equal(res.colorProfilePreserved, true)
    assert.deepEqual(verifyClean(res.data, null), { clean: true, violations: [] })

    // Verify riffSize === out.byteLength - 8
    const outView = new DataView(res.data.buffer, res.data.byteOffset, res.data.byteLength)
    assert.equal(outView.getUint32(4, true), res.data.byteLength - 8)

    // Verify VP8X flags: ICCP(0x20) | ALPHA(0x10) | EXIF(0x08) = 0x38 (XMP 0x04 cleared!)
    assert.equal(res.data[20], 0x38)
    // Verify canvas dimension bytes 4..9 of VP8X payload (offsets 24..29 in file) untouched
    assert.deepEqual(Array.from(res.data.subarray(24, 30)), canvasBytes)

    // Verify VP8 bitstream & 34B EXIF chunk
    const afterRep = inspect(res.data)
    const vp8Seg = afterRep.segments.find((s) => s.kind === 'VP8 ')
    assert.deepEqual(res.data.subarray(vp8Seg.offset, vp8Seg.offset + vp8Seg.length), vp8)
    const exifSeg = afterRep.segments.find((s) => s.kind === 'EXIF')
    assert.equal(exifSeg.length, 34)

    // Drop color & orientation -> VP8X flags keep ONLY ALPHA (0x10)
    const bare = scrub(dirtyWebp, { preserveOrientation: false, preserveColorProfile: false })
    assert.equal(bare.orientationPreserved, null)
    assert.equal(bare.colorProfilePreserved, false)
    assert.equal(bare.data[20], 0x10)
    assert.deepEqual(verifyClean(bare.data, { allowOrientationOnly: false }), {
      clean: true,
      violations: []
    })
  })
})
