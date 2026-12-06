import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { concatBytes } from '../src/detect.js'
import { buildOrientationTiff } from '../src/tiff.js'
import { inspectWebp } from '../src/webp.js'

export function makeRiffChunk (fourcc, payload) {
  const pad = payload.byteLength & 1
  const out = new Uint8Array(8 + payload.byteLength + pad)
  const view = new DataView(out.buffer)
  for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i)
  view.setUint32(4, payload.byteLength, true)
  out.set(payload, 8)
  return out
}

export function makeWebpContainer (chunks, trailing = null) {
  const body = concatBytes(chunks)
  const header = new Uint8Array(12)
  header.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  new DataView(header.buffer).setUint32(4, 4 + body.byteLength, true)
  header.set([0x57, 0x45, 0x42, 0x50], 8) // WEBP
  return trailing ? concatBytes([header, body, trailing]) : concatBytes([header, body])
}

describe('inspectWebp', () => {
  it('parses VP8X, ICCP, odd-padded XMP (RFC 9649 space and NUL), EXIF, and post-RIFF trailing bytes', () => {
    const vp8xPayload = new Uint8Array([0x20 | 0x08 | 0x04, 0, 0, 0, 0x3F, 0x00, 0x00, 0x1F, 0x00, 0x00])
    const vp8x = makeRiffChunk('VP8X', vp8xPayload)
    const iccp = makeRiffChunk('ICCP', new Uint8Array([1, 2, 3, 4, 5])) // odd 5 bytes -> 1 pad byte
    const vp8 = makeRiffChunk('VP8 ', new Uint8Array([0x9D, 0x01, 0x2A, 0x01, 0x00, 0x01, 0x00]))
    const exif = makeRiffChunk('EXIF', concatBytes([new TextEncoder().encode('Exif\0\0'), buildOrientationTiff(5)]))
    const xmpSpace = makeRiffChunk('XMP ', new TextEncoder().encode('<x:xmpmeta>Stable Diffusion XL</x:xmpmeta>'))
    const xmpNul = makeRiffChunk('XMP\0', new TextEncoder().encode('<rdf:RDF/>\0'))
    const trailing = new TextEncoder().encode('APPENDED_DATA')

    const webp = makeWebpContainer([vp8x, iccp, vp8, exif, xmpSpace, xmpNul], trailing)
    const rep = inspectWebp(webp)

    assert.equal(rep.format, 'webp')
    assert.equal(rep.orientation, 5)
    assert.equal(rep.hasColorProfile, true)
    assert.deepEqual(rep.leakFlags, ['ai-prompt', 'xmp', 'trailing'])
    assert.ok(rep.xmp.includes('Stable Diffusion XL'))
    assert.equal(rep.trailingData.byteLength, trailing.byteLength)
  })

  it('handles corrupt EXIF, unknown RIFF chunks, bogus riffSize < 4, and truncated chunks safely', () => {
    const badExif = makeRiffChunk('EXIF', new Uint8Array([0x00, 0x01]))
    const custom = makeRiffChunk('ABCD', new Uint8Array([1]))
    const webp = makeWebpContainer([badExif, custom])
    const rep = inspectWebp(webp)
    assert.deepEqual(rep.leakFlags, ['exif'])

    // Bogus riffSize = 2 (< 4) and truncated chunk header
    const tiny = new Uint8Array([
      0x52, 0x49, 0x46, 0x46,
      0x02, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50
    ])
    assert.equal(inspectWebp(tiny).segments.length, 0)

    const truncChunk = new Uint8Array([
      0x52, 0x49, 0x46, 0x46,
      0x20, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50,
      0x56, 0x50, 0x38, 0x20,
      0xFF, 0x00, 0x00, 0x00
    ])
    assert.equal(inspectWebp(truncChunk).segments.length, 0)
  })
})
