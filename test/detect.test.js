import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { detectFormat, toBytes } from '../src/detect.js'

describe('detectFormat & toBytes', () => {
  it('detects JPEG magic bytes', () => {
    assert.equal(detectFormat(new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9])), 'jpeg')
    assert.equal(detectFormat(new Uint8Array([0xFF, 0xD8]).buffer), 'jpeg')
  })

  it('detects PNG 8-byte signature', () => {
    const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    assert.equal(detectFormat(png), 'png')
    assert.equal(detectFormat(png.subarray(0, 7)), 'unknown')
  })

  it('detects RIFF/WEBP 12-byte container signature', () => {
    const webp = new Uint8Array([
      0x52, 0x49, 0x46, 0x46,
      0x14, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50
    ])
    assert.equal(detectFormat(webp), 'webp')

    // RIFF WAVE (not WEBP)
    const wav = new Uint8Array([
      0x52, 0x49, 0x46, 0x46,
      0x14, 0x00, 0x00, 0x00,
      0x57, 0x41, 0x56, 0x45
    ])
    assert.equal(detectFormat(wav), 'unknown')
  })

  it('returns unknown for empty, truncated, and non-binary inputs', () => {
    assert.equal(detectFormat(new Uint8Array(0)), 'unknown')
    assert.equal(detectFormat(new Uint8Array([0xFF])), 'unknown')
    assert.equal(detectFormat(new Uint8Array([0x47, 0x49, 0x46, 0x38])), 'unknown')
    assert.equal(detectFormat(undefined), 'unknown')
  })

  it('normalizes ArrayBuffer, DataView, and Uint8Array without unintended copies', () => {
    const u8 = new Uint8Array([1, 2, 3, 4])
    assert.equal(toBytes(u8), u8)

    const dv = new DataView(u8.buffer, 1, 2)
    assert.deepEqual(Array.from(toBytes(dv)), [2, 3])
    assert.deepEqual(Array.from(toBytes(u8.buffer)), [1, 2, 3, 4])
    assert.equal(toBytes('invalid').byteLength, 0)
  })
})
