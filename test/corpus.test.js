import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deflateSync, inflateSync } from 'node:zlib'
import * as publicApi from '../src/index.js'
import {
  crc32,
  inspect,
  inspectAsync,
  scrub,
  verifyClean
} from '../src/index.js'
import { concatBytes } from '../src/detect.js'
import { PNG_SIGNATURE, inflateDeflate } from '../src/png.js'
import { parseTiff } from '../src/tiff.js'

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

function makeWebp (chunks) {
  const body = concatBytes(chunks)
  const header = new Uint8Array(12)
  header.set([0x52, 0x49, 0x46, 0x46], 0)
  new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true)
  header.set([0x57, 0x45, 0x42, 0x50], 8)
  return concatBytes([header, body])
}

/**
 * Decode uncompressed filter-0 RGBA pixel rows from all IDAT chunks in a PNG buffer.
 */
function decodePngRgbaPixels (pngBytes, width, height) {
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength)
  const idatPayloads = []
  let pos = 8
  while (pos + 8 <= pngBytes.byteLength) {
    const len = view.getUint32(pos, false)
    const type = String.fromCharCode(
      pngBytes[pos + 4],
      pngBytes[pos + 5],
      pngBytes[pos + 6],
      pngBytes[pos + 7]
    )
    if (type === 'IDAT') {
      idatPayloads.push(pngBytes.subarray(pos + 8, pos + 8 + len))
    }
    if (type === 'IEND') break
    pos += 12 + len
  }
  const rawScanlines = new Uint8Array(inflateSync(concatBytes(idatPayloads)))
  const rowStride = 1 + width * 4
  assert.equal(rawScanlines.byteLength, height * rowStride)
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    assert.equal(rawScanlines[y * rowStride], 0) // Filter type 0 (None)
    rgba.set(
      rawScanlines.subarray(y * rowStride + 1, (y + 1) * rowStride),
      y * width * 4
    )
  }
  return rgba
}

/**
 * Build a forensic little-endian TIFF containing extended IFD0, XP UTF-16LE, ExifIFD, and GPS tags.
 */
function buildExtendedForensicTiff (aiUserComment) {
  const chunks = []
  let length = 0
  function alloc (size) {
    const buf = new Uint8Array(size)
    const offset = length
    chunks.push(buf)
    length += size
    return { buf, view: new DataView(buf.buffer), offset }
  }

  const hdr = alloc(8)
  hdr.buf.set([0x49, 0x49, 0x2A, 0x00])

  function addAscii (str) {
    const b = new TextEncoder().encode(str + '\0')
    const blk = alloc(b.byteLength)
    blk.buf.set(b)
    return { offset: blk.offset, count: b.byteLength }
  }

  function addUtf16Le (str, oddTail = false) {
    const out = new Uint8Array(str.length * 2 + 2 + (oddTail ? 1 : 0))
    for (let i = 0; i < str.length; i++) {
      out[i * 2] = str.charCodeAt(i) & 0xFF
      out[i * 2 + 1] = str.charCodeAt(i) >>> 8
    }
    const blk = alloc(out.byteLength)
    blk.buf.set(out)
    return { offset: blk.offset, count: out.byteLength }
  }

  function addRationals (pairs) {
    const blk = alloc(pairs.length * 8)
    pairs.forEach(([n, d], i) => {
      blk.view.setUint32(i * 8, n, true)
      blk.view.setUint32(i * 8 + 4, d, true)
    })
    return blk.offset
  }

  function writeIfd (entries) {
    const blk = alloc(2 + entries.length * 12 + 4)
    blk.view.setUint16(0, entries.length, true)
    entries.forEach((e, i) => {
      const p = 2 + i * 12
      blk.view.setUint16(p, e.tag, true)
      blk.view.setUint16(p + 2, e.type, true)
      blk.view.setUint32(p + 4, e.count, true)
      if (e.inlineShort !== undefined) {
        blk.view.setUint16(p + 8, e.inlineShort, true)
      } else {
        blk.view.setUint32(p + 8, e.offset, true)
      }
    })
    blk.view.setUint32(2 + entries.length * 12, 0, true)
    return blk.offset
  }

  const desc = addAscii('Portrait photo')
  const host = addAscii('Ivos-MacBook-Pro.local')
  const xpTitle = addUtf16Le('Confidential Draft', true)
  const xpComment = addUtf16Le('Internal review')

  const tz = addAscii('+01:00')
  const owner = addAscii('Ivo von Putzer')
  const uid = addAscii('a1b2c3d4e5f60718293a4b5c6d7e8f90')
  const lensSn = addAscii('LENS-778899')
  const ucBytes = concatBytes([
    new Uint8Array([0x41, 0x53, 0x43, 0x49, 0x49, 0, 0, 0]),
    new TextEncoder().encode(aiUserComment + '\0')
  ])
  const ucBlk = alloc(ucBytes.byteLength)
  ucBlk.buf.set(ucBytes)

  const exifSub = writeIfd([
    { tag: 0x9011, type: 2, count: tz.count, offset: tz.offset },
    { tag: 0x9286, type: 7, count: ucBytes.byteLength, offset: ucBlk.offset },
    { tag: 0xA420, type: 2, count: uid.count, offset: uid.offset },
    { tag: 0xA430, type: 2, count: owner.count, offset: owner.offset },
    { tag: 0xA435, type: 2, count: lensSn.count, offset: lensSn.offset }
  ])

  const latOff = addRationals([[46, 1], [30, 1], [0, 1]])
  const lonOff = addRationals([[11, 1], [21, 1], [0, 1]])
  const dirOff = addRationals([[1825, 10]]) // 182.5 deg
  const spdOff = addRationals([[12, 1]]) // 12 km/h
  const errOff = addRationals([[35, 10]]) // 3.5 m

  const gpsSub = writeIfd([
    { tag: 0x0002, type: 5, count: 3, offset: latOff },
    { tag: 0x0004, type: 5, count: 3, offset: lonOff },
    { tag: 0x000D, type: 5, count: 1, offset: spdOff },
    { tag: 0x0011, type: 5, count: 1, offset: dirOff },
    { tag: 0x001F, type: 5, count: 1, offset: errOff }
  ])

  const ifd0 = writeIfd([
    { tag: 0x010E, type: 2, count: desc.count, offset: desc.offset },
    { tag: 0x0112, type: 3, count: 1, inlineShort: 6 },
    { tag: 0x013C, type: 2, count: host.count, offset: host.offset },
    { tag: 0x8769, type: 4, count: 1, offset: exifSub },
    { tag: 0x8825, type: 4, count: 1, offset: gpsSub },
    { tag: 0x9C9B, type: 1, count: xpTitle.count, offset: xpTitle.offset },
    { tag: 0x9C9C, type: 1, count: xpComment.count, offset: xpComment.offset }
  ])
  hdr.view.setUint32(4, ifd0, true)

  return concatBytes(chunks)
}

describe('Golden Container Corpus & Decoded RGBA Pixel-Identity Proofs', () => {
  it('keeps 2x2 PNG & APNG decoded RGBA pixels + HDR color chunks byte-identical while stripping caBX, tIME, and NUL-less tEXt', () => {
    // 2x2 RGBA pixels (Red, Green, Blue, White) with PNG filter byte 0 per row
    const expectedRgba = new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 255, 255, 255, 128
    ])
    const rawRows = new Uint8Array([
      0, ...expectedRgba.subarray(0, 8),
      0, ...expectedRgba.subarray(8, 16)
    ])
    const compressedIdat = new Uint8Array(deflateSync(rawRows))
    // Split compressed stream across two IDAT chunks to verify multi-IDAT reassembly
    const idat1 = makePngChunk('IDAT', compressedIdat.subarray(0, 8))
    const idat2 = makePngChunk('IDAT', compressedIdat.subarray(8))

    const ihdr = makePngChunk('IHDR', new Uint8Array([0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0]))
    const cicp = makePngChunk('cICP', new Uint8Array([9, 16, 0, 1])) // Rec.2020 PQ HDR
    const mdcv = makePngChunk('mDCv', new Uint8Array(24).fill(1))
    const clli = makePngChunk('cLLI', new Uint8Array([0, 16, 0, 0, 0, 4, 0, 0]))
    const phys = makePngChunk('pHYs', new Uint8Array([0, 0, 11, 19, 0, 0, 11, 19, 1]))
    const bkgd = makePngChunk('bKGD', new Uint8Array([0, 255, 0, 255, 0, 255]))

    // Removable metadata & C2PA JUMBF chunks
    const cabxC2pa = makePngChunk('caBX', new TextEncoder().encode('\0\0\0\x18jumbc2pa.manifest'))
    const nulLessText = makePngChunk('tEXt', new TextEncoder().encode('malformed-no-nul-delimiter'))
    const nulLessZtxt = makePngChunk('zTXt', new TextEncoder().encode('no-nul'))
    const nulLessItxt = makePngChunk('iTXt', new TextEncoder().encode('key\0\x00\x00missing-other-nuls'))
    const timeOnly = makePngChunk('tIME', new Uint8Array([0x07, 0xEA, 12, 27, 15, 0, 0]))
    const vendorChunk = makePngChunk('orNT', new Uint8Array([6]))
    const iend = makePngChunk('IEND', new Uint8Array(0))

    const dirtyPng = concatBytes([
      PNG_SIGNATURE, ihdr, cicp, mdcv, clli, phys, bkgd,
      cabxC2pa, nulLessText, nulLessZtxt, nulLessItxt, timeOnly, vendorChunk,
      idat1, idat2, iend
    ])

    const beforePixels = decodePngRgbaPixels(dirtyPng, 2, 2)
    assert.deepEqual(beforePixels, expectedRgba)

    const rep = inspect(dirtyPng)
    assert.equal(rep.hasColorProfile, true)
    assert.ok(rep.leakFlags.includes('ai-prompt')) // from caBX C2PA!
    assert.ok(rep.leakFlags.includes('text')) // from NUL-less tEXt!

    const gateBefore = verifyClean(dirtyPng)
    assert.equal(gateBefore.clean, false)
    assert.ok(gateBefore.violations.some((v) => v.includes('caBX')))
    assert.ok(gateBefore.violations.some((v) => v.includes('tIME')))

    // Also verify a PNG containing ONLY tIME fails verifyClean!
    const onlyTimePng = concatBytes([PNG_SIGNATURE, ihdr, timeOnly, idat1, idat2, iend])
    assert.equal(verifyClean(onlyTimePng).clean, false)

    const scrubbed = scrub(dirtyPng)
    assert.equal(scrubbed.colorProfilePreserved, true)
    assert.deepEqual(verifyClean(scrubbed.data), { clean: true, violations: [] })

    const afterPixels = decodePngRgbaPixels(scrubbed.data, 2, 2)
    assert.deepEqual(afterPixels, expectedRgba) // 100% pixel-identical!

    // APNG animation chunks (acTL, fcTL, fdAT) preserved byte-for-byte
    const actl = makePngChunk('acTL', new Uint8Array([0, 0, 0, 2, 0, 0, 0, 0]))
    const fctl1 = makePngChunk('fcTL', new Uint8Array(26).fill(2))
    const fctl2 = makePngChunk('fcTL', new Uint8Array(26).fill(3))
    const fdat = makePngChunk('fdAT', new Uint8Array([0, 0, 0, 1, ...compressedIdat]))
    const apng = concatBytes([PNG_SIGNATURE, ihdr, actl, fctl1, idat1, idat2, fctl2, fdat, cabxC2pa, iend])
    const cleanApng = scrub(apng)
    assert.deepEqual(verifyClean(cleanApng.data), { clean: true, violations: [] })
    const fdatSeg = inspect(cleanApng.data).segments.find((s) => s.kind === 'fdAT')
    assert.deepEqual(cleanApng.data.subarray(fdatSeg.offset, fdatSeg.offset + fdatSeg.length), fdat)
  })

  it('detects EXIF UserComment AI prompts, multi-chunk ICC, C2PA APP11:JUMBF, and malformed short JFIF in JPEG', () => {
    const tiff = buildExtendedForensicTiff('masterpiece, 1girl\nSteps: 30, Negative prompt: bad anatomy')
    const soi = new Uint8Array([0xFF, 0xD8])
    const shortJfif = makeJpegSeg(0xE0, new TextEncoder().encode('JFIF\0\x01')) // < 14 bytes!
    const exifApp1 = makeJpegSeg(0xE1, concatBytes([new TextEncoder().encode('Exif\0\0'), tiff]))
    const icc1 = makeJpegSeg(0xE2, concatBytes([new TextEncoder().encode('ICC_PROFILE\0'), new Uint8Array([1, 2, 0xAA, 0xBB])]))
    const icc2 = makeJpegSeg(0xE2, concatBytes([new TextEncoder().encode('ICC_PROFILE\0'), new Uint8Array([2, 2, 0xCC, 0xDD])]))
    const app11C2pa = makeJpegSeg(0xEB, new TextEncoder().encode('JP\0\x01\0\0\0\x01\0\0\0\x14jumbc2pa.claim'))
    const app11JumbfOnly = makeJpegSeg(0xEB, new TextEncoder().encode('JP\0\x01\0\0\0\x01\0\0\0\x0Cjumbxxxx'))
    const app11Plain = makeJpegSeg(0xEB, new TextEncoder().encode('PLAIN_APP11'))
    // 128 KB entropy scan with trailing escaped 0xFF 0x00 right before EOI to test SIMD indexOf boundary
    const bigEntropy = new Uint8Array(128 * 1024).fill(0x55)
    bigEntropy[64000] = 0xFF
    bigEntropy[64001] = 0x00
    bigEntropy[bigEntropy.byteLength - 2] = 0xFF
    bigEntropy[bigEntropy.byteLength - 1] = 0x00
    const sos = concatBytes([makeJpegSeg(0xDA, new Uint8Array([1, 1, 0, 0, 63, 0])), bigEntropy])
    const eoi = new Uint8Array([0xFF, 0xD9])

    const jpeg = concatBytes([
      soi, shortJfif, exifApp1, icc1, icc2, app11C2pa, app11JumbfOnly, app11Plain, sos, eoi
    ])

    const rep = inspect(jpeg)
    assert.ok(rep.leakFlags.includes('ai-prompt'))
    assert.ok(rep.leakFlags.includes('gps'))
    assert.ok(rep.leakFlags.includes('exif'))
    assert.equal(rep.exif.ifd0.ImageDescription, 'Portrait photo')
    assert.equal(rep.exif.ifd0.HostComputer, 'Ivos-MacBook-Pro.local')
    assert.equal(rep.exif.ifd0.XPTitle, 'Confidential Draft')
    assert.equal(rep.exif.ifd0.XPComment, 'Internal review')
    assert.equal(rep.exif.exifIfd.OffsetTimeOriginal, '+01:00')
    assert.equal(rep.exif.exifIfd.CameraOwnerName, 'Ivo von Putzer')
    assert.equal(rep.exif.exifIfd.ImageUniqueID, 'a1b2c3d4e5f60718293a4b5c6d7e8f90')
    assert.equal(rep.exif.exifIfd.LensSerialNumber, 'LENS-778899')
    assert.equal(rep.exif.gps.direction, 182.5)
    assert.equal(rep.exif.gps.speed, 12)
    assert.equal(rep.exif.gps.hPositioningError, 3.5)

    // Verify EXIF UserComment AI prompt detection in isolation (no C2PA / XMP / textChunks) + SOS ending with 0xFF 0x00 at EOF
    const exifOnlyAiJpeg = concatBytes([
      soi,
      exifApp1,
      makeJpegSeg(0xDA, new Uint8Array([1, 1, 0, 0, 63, 0])),
      new Uint8Array([0x12, 0xFF, 0x00])
    ])
    assert.ok(inspect(exifOnlyAiJpeg).leakFlags.includes('ai-prompt'))

    // Verify malformed short JFIF is marked removable and caught by verifyClean even in isolation
    const onlyShortJfif = concatBytes([soi, shortJfif, sos, eoi])
    const shortGate = verifyClean(onlyShortJfif)
    assert.equal(shortGate.clean, false)
    assert.ok(shortGate.violations.some((v) => v.includes('APP0:JFIF')))

    const scrubbed = scrub(jpeg)
    assert.equal(scrubbed.orientationPreserved, 6)
    assert.equal(scrubbed.colorProfilePreserved, true)
    assert.deepEqual(verifyClean(scrubbed.data), { clean: true, violations: [] })

    const afterRep = inspect(scrubbed.data)
    const keptIcc = afterRep.segments.filter((s) => s.kind === 'APP2:ICC')
    assert.equal(keptIcc.length, 2)
    assert.deepEqual(scrubbed.data.subarray(keptIcc[0].offset, keptIcc[0].offset + keptIcc[0].length), icc1)
    assert.deepEqual(scrubbed.data.subarray(keptIcc[1].offset, keptIcc[1].offset + keptIcc[1].length), icc2)
  })

  it('scrubs lossless VP8L and animated WebP, strips unknown C2PA RIFF chunks, and clears stale VP8X ICCP flag', () => {
    // 1. Simple lossless VP8L WebP
    const vp8l = makeRiffChunk('VP8L', new Uint8Array([0x2F, 0x01, 0x00, 0x00, 0x00]))
    const losslessWebp = makeWebp([vp8l])
    assert.deepEqual(verifyClean(losslessWebp), { clean: true, violations: [] })
    const scrubbedLossless = scrub(losslessWebp)
    assert.deepEqual(scrubbedLossless.data, losslessWebp)

    // 2. Animated WebP with stale ICCP bit (0x20) when NO ICCP chunk exists + ANIM + ANMF + C2PA chunk
    // Flags: stale ICCP(0x20) | ALPHA(0x10) | ANIMATION(0x02) = 0x32
    const vp8x = makeRiffChunk('VP8X', new Uint8Array([0x32, 0, 0, 0, 15, 0, 0, 15, 0, 0]))
    const anim = makeRiffChunk('ANIM', new Uint8Array([0, 0, 0, 0, 0, 0]))
    const anmf = makeRiffChunk('ANMF', new Uint8Array(20).fill(7))
    const c2paChunk = makeRiffChunk('C2PA', new TextEncoder().encode('jumbc2pa.assertions'))
    const animWebp = makeWebp([vp8x, anim, anmf, c2paChunk])

    const rep = inspect(animWebp)
    assert.ok(rep.leakFlags.includes('ai-prompt'))
    assert.equal(verifyClean(animWebp).clean, false)

    const cleanAnim = scrub(animWebp)
    assert.equal(cleanAnim.colorProfilePreserved, false)
    // Stale 0x20 ICCP bit cleared, leaving ALPHA(0x10) | ANIMATION(0x02) = 0x12!
    assert.equal(cleanAnim.data[20], 0x12)
    assert.deepEqual(verifyClean(cleanAnim.data), { clean: true, violations: [] })
  })

  it('enforces cumulative 4 MB budget across multi-chunk PNGs and handles missing DecompressionStream / invalid Orientation', async () => {
    // Two 2.5 MB zTXt chunks: first succeeds (2.5 MB <= 4 MB), second exceeds remaining 1.5 MB budget!
    const twoPointFiveMb = new Uint8Array(deflateSync(Buffer.alloc(2.5 * 1024 * 1024, 0x58)))
    const z1 = makePngChunk('zTXt', concatBytes([new TextEncoder().encode('chunk1\0'), new Uint8Array([0]), twoPointFiveMb]))
    const z2 = makePngChunk('zTXt', concatBytes([new TextEncoder().encode('chunk2\0'), new Uint8Array([0]), twoPointFiveMb]))
    const png = concatBytes([
      PNG_SIGNATURE,
      makePngChunk('IHDR', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
      z1,
      z2,
      makePngChunk('IEND', new Uint8Array(0))
    ])

    const rep = await inspectAsync(png)
    assert.equal(rep.textChunks[0].value.length, 2.5 * 1024 * 1024)
    assert.equal(rep.textChunks[1].value, null)

    // Guard when maxBytes <= 0 or DecompressionStream is unavailable
    assert.equal(await inflateDeflate(twoPointFiveMb, 0), null)
    const origDs = globalThis.DecompressionStream
    try {
      // @ts-ignore
      globalThis.DecompressionStream = undefined
      assert.equal(await inflateDeflate(twoPointFiveMb), null)
    } finally {
      globalThis.DecompressionStream = origDs
    }

    // Out-of-spec Orientation = 0 in IFD0 is flagged as non-sole-orientation metadata
    const badOriTiff = new Uint8Array([
      0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08,
      0x00, 0x01,
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00
    ])
    const badOriParsed = parseTiff(badOriTiff)
    assert.equal(badOriParsed.orientation, null)
    assert.equal(badOriParsed.hasNonOrientationTag, true)

    // Out-of-bounds Orientation count (> buffer length) also sets hasNonOrientationTag
    const oobOriTiff = new Uint8Array([
      0x4D, 0x4D, 0x00, 0x2A, 0x00, 0x00, 0x00, 0x08,
      0x00, 0x01,
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x10, 0x00, 0x00, 0x06, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00
    ])
    assert.equal(parseTiff(oobOriTiff).hasNonOrientationTag, true)
  })

  it('keeps src/index.d.ts function declarations 1:1 with runtime exports in src/index.js', () => {
    const dts = readFileSync(new URL('../src/index.d.ts', import.meta.url), 'utf8')
    const runtimeExports = Object.keys(publicApi).sort()
    const declaredFunctions = Array.from(
      dts.matchAll(/^export function (\w+)\s*\(/gm),
      (m) => m[1]
    ).sort()
    assert.deepEqual(declaredFunctions, runtimeExports)
  })
})
