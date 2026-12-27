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
import { parseTiff, buildOrientationTiff } from '../src/tiff.js'
import { PNG_SIGNATURE } from '../src/png.js'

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

describe('Dedicated Structure-Aware Codec Fuzz Suite (25,000 iterations)', () => {
  it('survives 25,000 random, truncated, spliced, and bit-flipped buffers with zero uncaught exceptions', async () => {
    const rng = createPrng(0x20261227)
    const tiffSeed = buildOrientationTiff(6)

    const jpegSeed = concatBytes([
      new Uint8Array([0xFF, 0xD8]),
      makeJpegSeg(0xE0, new Uint8Array([0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 9, 9, 9])),
      makeJpegSeg(0xE1, concatBytes([new TextEncoder().encode('Exif\0\0'), tiffSeed])),
      makeJpegSeg(0xE1, concatBytes([new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0'), new TextEncoder().encode('<x:xmpmeta>c2pa</x:xmpmeta>')])),
      makeJpegSeg(0xE2, concatBytes([new TextEncoder().encode('ICC_PROFILE\0'), new Uint8Array([1, 1, 2, 3])])),
      makeJpegSeg(0xEB, new TextEncoder().encode('JP\0\0\0\0jumbc2pa')),
      makeJpegSeg(0xED, new TextEncoder().encode('Photoshop 3.0\0')),
      makeJpegSeg(0xFE, new TextEncoder().encode('Steps: 10')),
      makeJpegSeg(0xDA, new Uint8Array([1, 1, 0, 0, 63, 0])),
      new Uint8Array([0xFF, 0x00, 0x12, 0xFF, 0xD0, 0x34, 0xFF, 0xD9, 0x99])
    ])

    const pngSeed = concatBytes([
      PNG_SIGNATURE,
      makePngChunk('IHDR', new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
      makePngChunk('sRGB', new Uint8Array([0])),
      makePngChunk('eXIf', tiffSeed),
      makePngChunk('caBX', new TextEncoder().encode('\0\0\0\x10jumbc2pa')),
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
    const c2pa = makeRiffChunk('C2PA', new TextEncoder().encode('jumbc2pa'))
    const vp8 = makeRiffChunk('VP8 ', new Uint8Array([0, 1, 2, 3]))
    const webpBody = concatBytes([vp8x, iccp, vp8, exif, xmp, c2pa])
    const webpHdr = new Uint8Array(12)
    webpHdr.set([0x52, 0x49, 0x46, 0x46], 0)
    new DataView(webpHdr.buffer).setUint32(4, 4 + webpBody.byteLength, true)
    webpHdr.set([0x57, 0x45, 0x42, 0x50], 8)
    const webpSeed = concatBytes([webpHdr, webpBody])

    const seeds = [jpegSeed, pngSeed, webpSeed]

    for (let i = 0; i < 25000; i++) {
      let candidate
      const strategy = i % 5
      if (strategy === 0) {
        // Pure random bytes (0..384 B)
        candidate = rng.bytes(rng.nextInt(385))
      } else if (strategy === 1) {
        // Truncated prefix of a valid container
        const base = seeds[rng.nextInt(seeds.length)]
        candidate = base.subarray(0, rng.nextInt(base.byteLength + 1))
      } else if (strategy === 2) {
        // Cross-format splice of two containers
        const a = seeds[rng.nextInt(seeds.length)]
        const b = seeds[rng.nextInt(seeds.length)]
        candidate = concatBytes([
          a.subarray(0, rng.nextInt(a.byteLength)),
          b.subarray(rng.nextInt(b.byteLength))
        ])
      } else {
        // Header-preserved byte & length-field mutations
        const base = seeds[i % seeds.length]
        candidate = base.slice()
        const mutations = 1 + rng.nextInt(10)
        for (let m = 0; m < mutations && candidate.byteLength > 0; m++) {
          const minIdx = (strategy === 3 && candidate.byteLength > 12) ? 12 : 0
          const pos = minIdx + rng.nextInt(candidate.byteLength - minIdx)
          candidate[pos] = rng.nextByte()
        }
      }

      const sum = crc32(candidate)
      assert.equal(typeof sum, 'number')

      const fmt = detectFormat(candidate)
      const rep = inspect(candidate)
      assert.equal(rep.format, fmt)

      // Run async inflate path on every PNG candidate + periodic non-PNGs
      if (fmt === 'png' || (i & 15) === 0) {
        const asyncRep = await inspectAsync(candidate)
        assert.equal(asyncRep.format, fmt)
      }

      const gate = verifyClean(candidate)
      assert.equal(typeof gate.clean, 'boolean')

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
