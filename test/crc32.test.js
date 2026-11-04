import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { crc32 } from '../src/crc32.js'

describe('crc32', () => {
  it('matches IEEE 802.3 check value 0xCBF43926 for "123456789"', () => {
    const input = new TextEncoder().encode('123456789')
    assert.equal(crc32(input), 0xCBF43926)
  })

  it('returns 0 for empty input and nullish fallback', () => {
    assert.equal(crc32(new Uint8Array(0)), 0x00000000)
    assert.equal(crc32(null), 0x00000000)
  })

  it('accepts ArrayBuffer, DataView, and offset Uint8Array subarrays', () => {
    const raw = new TextEncoder().encode('xx123456789yy')
    const sub = raw.subarray(2, 11)
    assert.equal(crc32(sub), 0xCBF43926)

    const ab = sub.slice().buffer
    assert.equal(crc32(ab), 0xCBF43926)

    const view = new DataView(raw.buffer, raw.byteOffset + 2, 9)
    assert.equal(crc32(view), 0xCBF43926)
  })

  it('always returns an unsigned 32-bit integer (>= 0)', () => {
    const highBit = new Uint8Array([0x00])
    const val = crc32(highBit)
    assert.equal(val, 0xD202EF8D)
    assert.ok(val > 0x7FFFFFFF)
  })
})
