import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { inspectJpeg } from '../src/jpeg.js'
import { buildOrientationTiff } from '../src/tiff.js'
import { concatBytes } from '../src/detect.js'

function makeSeg (marker, payload, fillCount = 1) {
  const fill = new Uint8Array(fillCount).fill(0xFF)
  const header = new Uint8Array(3)
  header[0] = marker
  const view = new DataView(header.buffer)
  view.setUint16(1, payload.byteLength + 2, false)
  return concatBytes([fill, header, payload])
}

describe('inspectJpeg', () => {
  it('inspects progressive multi-scan SOS, escaped 0xFF00, RST markers, fill bytes, and post-EOI data', () => {
    const soi = new Uint8Array([0xFF, 0xD8])
    // JFIF with 1x1 RGB thumbnail (14 + 3 = 17 payload bytes -> segLen = 19 > 16)
    const jfifPayload = new Uint8Array([
      0x4A, 0x46, 0x49, 0x46, 0x00,
      0x01, 0x01, 0x00, 0x00, 0x48, 0x00, 0x48,
      0x01, 0x01,
      0xAA, 0xBB, 0xCC
    ])
    const app0Jfif = makeSeg(0xE0, jfifPayload, 2) // 0xFF 0xFF fill

    const app1Xmp = makeSeg(
      0xE1,
      concatBytes([
        new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0'),
        new TextEncoder().encode('<x:xmpmeta xmlns:c2pa="http://c2pa.org">ComfyUI</x:xmpmeta>\0')
      ])
    )
    const app2Icc = makeSeg(
      0xE2,
      concatBytes([
        new TextEncoder().encode('ICC_PROFILE\0'),
        new Uint8Array([1, 1, 0xde, 0xad, 0xbe, 0xef])
      ])
    )
    const app13Iptc = makeSeg(0xED, new TextEncoder().encode('Photoshop 3.0\0'))
    const app14Adobe = makeSeg(0xEE, new TextEncoder().encode('Adobe\0'))
    const comAi = makeSeg(0xFE, new TextEncoder().encode('masterpiece\nSteps: 25, Negative prompt: blurry'))
    const sof2 = makeSeg(0xC2, new Uint8Array([8, 0, 16, 0, 16, 1, 1, 0x11, 0]))

    // Progressive Scan 1 containing escaped 0xFF 0x00, fill 0xFF 0xFF 0x00, and RST0 (0xFF 0xD0)
    const sos1Header = makeSeg(0xDA, new Uint8Array([1, 1, 0, 0, 63, 0]))
    const sos1Entropy = new Uint8Array([0x12, 0xFF, 0x00, 0x34, 0xFF, 0xFF, 0x00, 0xFF, 0xD0, 0x56])

    // DHT + Progressive Scan 2
    const dht = makeSeg(0xC4, new Uint8Array([0x00, 0x01, 0x02]))
    const sos2Header = makeSeg(0xDA, new Uint8Array([1, 1, 0, 1, 63, 0]))
    const sos2Entropy = new Uint8Array([0x99, 0x88, 0x77])

    const eoi = new Uint8Array([0xFF, 0xD9])
    const mp4Trailer = new TextEncoder().encode('ftypmp42-motion-photo')

    const jpeg = concatBytes([
      soi,
      app0Jfif,
      app1Xmp,
      app2Icc,
      app13Iptc,
      app14Adobe,
      comAi,
      sof2,
      sos1Header,
      sos1Entropy,
      dht,
      sos2Header,
      sos2Entropy,
      eoi,
      mp4Trailer
    ])

    const report = inspectJpeg(jpeg)
    assert.equal(report.format, 'jpeg')
    assert.equal(report.byteLength, jpeg.byteLength)
    assert.equal(report.hasColorProfile, true)
    assert.equal(report.hasSensitiveMetadata, true)
    assert.deepEqual(report.leakFlags, [
      'ghost-thumb',
      'ai-prompt',
      'xmp',
      'iptc',
      'text',
      'trailing'
    ])
    assert.ok(report.xmp.includes('ComfyUI'))
    assert.equal(report.textChunks.length, 1)
    assert.equal(report.textChunks[0].chunkType, 'COM')
    assert.equal(report.textChunks[0].isAiPrompt, true)
    assert.deepEqual(report.trailingData, {
      offset: jpeg.byteLength - mp4Trailer.byteLength,
      byteLength: mp4Trailer.byteLength
    })

    const sosSegments = report.segments.filter((s) => s.kind === 'SOS')
    assert.equal(sosSegments.length, 2)
  })

  it('reports sole-Orientation EXIF as non-sensitive while preserving orientation integer', () => {
    const soi = new Uint8Array([0xFF, 0xD8])
    const cleanJfif = makeSeg(0xE0, new Uint8Array([
      0x4A, 0x46, 0x49, 0x46, 0x00,
      0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00
    ]))
    const oriApp1 = makeSeg(
      0xE1,
      concatBytes([new TextEncoder().encode('Exif\0\0'), buildOrientationTiff(6)])
    )
    const eoi = new Uint8Array([0xFF, 0xD9])
    const jpeg = concatBytes([soi, cleanJfif, oriApp1, eoi])

    const report = inspectJpeg(jpeg)
    assert.equal(report.orientation, 6)
    assert.deepEqual(report.leakFlags, [])
    assert.equal(report.hasSensitiveMetadata, false)
  })

  it('handles JFXX, Extended XMP, MPF, FPXR, generic APP segments, TEM, and malformed truncations safely', () => {
    const soi = new Uint8Array([0xFF, 0xD8])
    const tem = new Uint8Array([0xFF, 0x01])
    const jfxx = makeSeg(0xE0, new TextEncoder().encode('JFXX\0\x10'))
    const customApp0 = makeSeg(0xE0, new TextEncoder().encode('AVI1\0'))
    const corruptExif = makeSeg(0xE1, new TextEncoder().encode('Exif\0\0BAD'))
    const extXmpHeader = concatBytes([
      new TextEncoder().encode('http://ns.adobe.com/xmp/extension/\0'),
      new Uint8Array(40),
      new TextEncoder().encode('<rdf:Description>Midjourney</rdf:Description>')
    ])
    const extXmp = makeSeg(0xE1, extXmpHeader)
    const customApp1 = makeSeg(0xE1, new TextEncoder().encode('CUSTOM'))
    const mpf = makeSeg(0xE2, new TextEncoder().encode('MPF\0\x00\x00'))
    const fpxr = makeSeg(0xE2, new TextEncoder().encode('FPXR\x00\x00'))
    const customApp2 = makeSeg(0xE2, new TextEncoder().encode('OTHER2'))
    const app15 = makeSeg(0xEF, new Uint8Array([1, 2, 3]))
    const unknownFrame = makeSeg(0xDF, new Uint8Array([0])) // EXP marker
    const eoi = new Uint8Array([0xFF, 0xD9])

    const jpeg = concatBytes([
      soi, tem, jfxx, customApp0, corruptExif, extXmp, customApp1,
      mpf, fpxr, customApp2, app15, unknownFrame, eoi
    ])
    const rep = inspectJpeg(jpeg)
    assert.deepEqual(rep.leakFlags, ['ghost-thumb', 'ai-prompt', 'exif', 'xmp'])
    assert.ok(rep.segments.some((s) => s.kind === 'TEM'))
    assert.ok(rep.segments.some((s) => s.kind === 'APP2:MPF'))
    assert.ok(rep.segments.some((s) => s.kind === 'APP2:FPXR'))
    assert.ok(rep.segments.some((s) => s.kind === 'APP15'))

    // Truncated & malformed edge cases never throw
    assert.equal(inspectJpeg(new Uint8Array([0xFF, 0xD8, 0x00])).format, 'jpeg')
    assert.equal(inspectJpeg(new Uint8Array([0xFF, 0xD8, 0xFF])).format, 'jpeg')
    assert.equal(inspectJpeg(new Uint8Array([0xFF, 0xD8, 0xFF, 0x00])).format, 'jpeg')
    assert.equal(inspectJpeg(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, 0x00])).format, 'jpeg')
    assert.equal(inspectJpeg(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, 0x00, 0x01])).format, 'jpeg')
    assert.equal(inspectJpeg(new Uint8Array([0xFF, 0xD8, 0xFF, 0xDA, 0x00, 0x03, 0x00, 0xFF])).format, 'jpeg')
  })
})
