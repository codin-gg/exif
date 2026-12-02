import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import { crc32 } from '../src/crc32.js'
import { concatBytes } from '../src/detect.js'
import { buildOrientationTiff } from '../src/tiff.js'
import { PNG_SIGNATURE, inspectPng, inspectPngAsync } from '../src/png.js'

function makePngChunk (type, data) {
  const out = new Uint8Array(12 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.byteLength, false)
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i)
  }
  out.set(data, 8)
  const crc = crc32(out.subarray(4, 8 + data.byteLength))
  view.setUint32(8 + data.byteLength, crc, false)
  return out
}

function makeMinimalIhdr () {
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, 1, false)
  view.setUint32(4, 1, false)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  return makePngChunk('IHDR', ihdr)
}

describe('inspectPng & inspectPngAsync', () => {
  it('parses tEXt, zTXt, uncompressed/compressed iTXt, color chunks, eXIf, and trailing bytes', async () => {
    const tEXt = makePngChunk('tEXt', new TextEncoder().encode('parameters\0a cute cat, Steps: 20'))
    const zTxtCompressed = new Uint8Array(deflateSync(Buffer.from('Hidden workflow with ComfyUI nodes', 'latin1')))
    const zTXt = makePngChunk(
      'zTXt',
      concatBytes([new TextEncoder().encode('Source\0'), new Uint8Array([0]), zTxtCompressed])
    )
    const iTxtUncomp = makePngChunk(
      'iTXt',
      concatBytes([
        new TextEncoder().encode('Author\0'),
        new Uint8Array([0, 0]),
        new TextEncoder().encode('en\0Autor\0Ivo')
      ])
    )
    const xmpXml = '<x:xmpmeta>Midjourney v6</x:xmpmeta>'
    const xmpComp = new Uint8Array(deflateSync(Buffer.from(xmpXml, 'utf8')))
    const iTxtCompXmp = makePngChunk(
      'iTXt',
      concatBytes([
        new TextEncoder().encode('XML:com.adobe.xmp\0'),
        new Uint8Array([1, 0]),
        new TextEncoder().encode('\0\0'),
        xmpComp
      ])
    )
    const srgb = makePngChunk('sRGB', new Uint8Array([0]))
    // Non-standard Exif\0\0 prefixed eXIf chunk with Orientation = 3
    const exifChunk = makePngChunk(
      'eXIf',
      concatBytes([new TextEncoder().encode('Exif\0\0'), buildOrientationTiff(3)])
    )
    const idat = makePngChunk('IDAT', new Uint8Array([0x78, 0x9C, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]))
    const iend = makePngChunk('IEND', new Uint8Array(0))
    const trailer = new TextEncoder().encode('EXTRA_SECRET_PAYLOAD')

    const png = concatBytes([
      PNG_SIGNATURE,
      makeMinimalIhdr(),
      srgb,
      exifChunk,
      tEXt,
      zTXt,
      iTxtUncomp,
      iTxtCompXmp,
      idat,
      iend,
      trailer
    ])

    // Sync inspect leaves compressed chunks with value: null
    const syncRep = inspectPng(png)
    assert.equal(syncRep.format, 'png')
    assert.equal(syncRep.orientation, 3)
    assert.equal(syncRep.hasColorProfile, true)
    assert.deepEqual(syncRep.leakFlags, ['ai-prompt', 'xmp', 'text', 'trailing'])
    assert.equal(syncRep.textChunks.length, 4)
    assert.equal(syncRep.textChunks[0].value, 'a cute cat, Steps: 20')
    assert.equal(syncRep.textChunks[0].isAiPrompt, true)
    assert.equal(syncRep.textChunks[1].value, null)
    assert.equal(syncRep.textChunks[1].compressed, true)
    assert.equal(syncRep.textChunks[1].isAiPrompt, false) // key 'Source' alone isn't AI until inflated!
    assert.equal(syncRep.textChunks[2].value, 'Ivo')
    assert.equal(syncRep.textChunks[3].value, null)
    assert.equal(syncRep.xmp, null)

    // Async inspect inflates zTXt & compressed iTXt and promotes AI prompt + XMP
    const asyncRep = await inspectPngAsync(png)
    assert.equal(asyncRep.textChunks[1].value, 'Hidden workflow with ComfyUI nodes')
    assert.equal(asyncRep.textChunks[1].isAiPrompt, true)
    assert.equal(asyncRep.textChunks[3].value, xmpXml)
    assert.equal(asyncRep.xmp, xmpXml)
  })

  it('enforces the 4 MB DecompressionStream output guard and survives corrupt deflate data', async () => {
    // 5 MB of 'A's compresses down to ~5 KB (deflate bomb > 4 MB cap)
    const fiveMb = Buffer.alloc(5 * 1024 * 1024, 0x41)
    const bombDeflate = new Uint8Array(deflateSync(fiveMb))
    const bombChunk = makePngChunk(
      'zTXt',
      concatBytes([new TextEncoder().encode('Comment\0'), new Uint8Array([0]), bombDeflate])
    )
    const corruptChunk = makePngChunk(
      'zTXt',
      concatBytes([new TextEncoder().encode('Software\0'), new Uint8Array([0]), new Uint8Array([0xFF, 0x00, 0x12])])
    )
    const png = concatBytes([
      PNG_SIGNATURE,
      makeMinimalIhdr(),
      bombChunk,
      corruptChunk,
      makePngChunk('IEND', new Uint8Array(0))
    ])

    const rep = await inspectPngAsync(png)
    assert.equal(rep.textChunks.length, 2)
    assert.equal(rep.textChunks[0].value, null) // rejected by 4 MB guard!
    assert.equal(rep.textChunks[0].isAiPrompt, true) // key 'Comment' still matches AI key regex
    assert.equal(rep.textChunks[1].value, null) // corrupt deflate safely returns null
  })

  it('handles uncompressed XMP iTXt, corrupt eXIf, unknown chunks, and truncated chunks safely', () => {
    const xmpItxt = makePngChunk(
      'iTXt',
      concatBytes([
        new TextEncoder().encode('XML:com.adobe.xmp\0'),
        new Uint8Array([0, 0]),
        new TextEncoder().encode('\0\0<x:xmpmeta>clean</x:xmpmeta>')
      ])
    )
    const badExif = makePngChunk('eXIf', new Uint8Array([1, 2, 3]))
    const customChunk = makePngChunk('zzZz', new Uint8Array([9, 9]))
    const truncatedTail = new Uint8Array([0x00, 0x00, 0x10, 0x00, 0x49, 0x44, 0x41, 0x54, 0x01])

    const png = concatBytes([
      PNG_SIGNATURE,
      makeMinimalIhdr(),
      xmpItxt,
      badExif,
      customChunk,
      truncatedTail
    ])

    const rep = inspectPng(png)
    assert.equal(rep.xmp, '<x:xmpmeta>clean</x:xmpmeta>')
    assert.ok(rep.leakFlags.includes('exif'))
    assert.ok(rep.leakFlags.includes('xmp'))
  })
})
