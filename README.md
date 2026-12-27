# `@codin-gg/exif`
[![ci](https://img.shields.io/github/actions/workflow/status/codin-gg/exif/ci.yml?style=flat-square&label=ci)](https://github.com/codin-gg/exif/actions/workflows/ci.yml)
[![cd](https://img.shields.io/github/actions/workflow/status/codin-gg/exif/cd.yml?style=flat-square&label=cd)](https://github.com/codin-gg/exif/actions/workflows/cd.yml)
[![dependencies](https://img.shields.io/badge/dependencies-0-blue.svg?style=flat-square&colorB=44CC11)](package.json)
[![linter](https://img.shields.io/badge/style-neostandard-brightgreen.svg?style=flat-square)](https://github.com/neostandard/neostandard)
[![coverage](https://img.shields.io/coverallsCoverage/github/codin-gg/exif?branch=main&style=flat-square)](https://coveralls.io/github/codin-gg/exif?branch=main)
[![node](https://img.shields.io/badge/node-22%2B-blue.svg?style=flat-square)](https://nodejs.org/docs/latest-v22.x/api)
[![version](https://img.shields.io/npm/v/%40codin-gg%2Fexif.svg?style=flat-square&colorB=007EC6)](https://www.npmjs.com/package/@codin-gg/exif)
[![license](https://img.shields.io/badge/license-0BSD-blue.svg?style=flat-square&colorB=007EC6)](https://spdx.org/licenses/0BSD)

Zero-dependency, isomorphic ES2026 binary image metadata inspector and lossless scrubber for **JPEG**, **PNG**, and **WebP** containers.

Built for browser ES modules, Web Workers, Cloudflare Workers, Deno, Bun, and Node.js 22+ using pure standard binary primitives (`Uint8Array`, `DataView`, `TextDecoder`, `TextEncoder`, and `DecompressionStream('deflate')`).

## Key Guarantees

- **Zero Runtime Dependencies & Built-in TypeScript Types:** Pure ESM with relative `./*.js` imports and bundled `src/index.d.ts` declarations so `src/` can be installed via npm or vendored directly into browser modules and Web Workers without a bundler.
- **100% Lossless Pixel & Color Preservation:** Never decodes or re-encodes compressed image scans (`SOS`, `IDAT`, `fdAT`, `VP8 `, `VP8L`, `ALPH`). Embedded ICC & HDR color profiles (`APP2` `ICC_PROFILE`, PNG `iCCP`/`sRGB`/`gAMA`/`cHRM`/`cICP`/`mDCv`/`cLLI`, WebP `ICCP`) are preserved byte-for-byte by default, while strict PNG/WebP display-chunk allowlists drop C2PA `caBX` and unknown third-party metadata chunks.
- **Minimal Orientation Re-Injection:** Strips rich EXIF trees and ghost thumbnails while optionally re-injecting a minimal 26-byte raw TIFF (`Orientation` `0x0112` only) when input orientation is in `2..8`.
- **Forensic Leak Detection:** Flags GPS coordinates (with optional heading/speed/accuracy), `IFD1` and JFIF/JFXX ghost thumbnails, Stable Diffusion / ComfyUI / Midjourney / C2PA AI prompts & JUMBF provenance (`tEXt`/`zTXt`/`iTXt`/`COM`, EXIF `UserComment`/`ImageDescription`, XMP, JPEG `APP11:JUMBF`, PNG `caBX`), extended EXIF (`HostComputer`, Windows `XP*` UTF-16LE, `OffsetTimeOriginal`, `CameraOwnerName`, `ImageUniqueID`), IPTC (`APP13`), and post-EOF trailing streams (e.g., Motion Photo MP4 payloads).
- **Adversarial Byte Safety:** Immune to truncated headers, out-of-bounds lengths, divide-by-zero GPS rationals, cyclic IFD pointer loops (`Set` tracking + 512-entry IFD cap), and single- or multi-chunk deflate bombs (cumulative 4 MB output guard in `inspectAsync`).

## Installation

```bash
npm install @codin-gg/exif
```

## Quick Start

```js
import {
  detectFormat,
  inspect,
  inspectAsync,
  scrub,
  verifyClean,
  crc32
} from '@codin-gg/exif'

// 1. Synchronous forensic inspection
const report = inspect(imageBytes)
console.log(report.format)               // 'jpeg' | 'png' | 'webp' | 'unknown'
console.log(report.hasSensitiveMetadata) // true if leakFlags.length > 0
console.log(report.leakFlags)            // e.g. ['gps', 'ghost-thumb', 'exif', 'xmp']
console.log(report.exif?.gps)            // { lat, lon, altitude, timestamp }

// 2. Async inspection (inflates compressed PNG zTXt / iTXt chunks up to 4 MB)
const fullReport = await inspectAsync(imageBytes)

// 3. Lossless scrubbing (preserves pixel bitstreams, ICC profile, and orientation 2..8)
const result = scrub(imageBytes, {
  preserveOrientation: true,
  preserveColorProfile: true
})

// 4. Independent clean verification gate
const check = verifyClean(result.data, { allowOrientationOnly: true })
console.log(check) // { clean: true, violations: [] }
```

## Public API (`v1.0.0`)

All functions accept `Uint8Array | ArrayBuffer`.

### `detectFormat(input) -> 'jpeg' | 'png' | 'webp' | 'unknown'`

Identifies the container format from magic header bytes (`0xFF 0xD8` for JPEG, 8-byte PNG signature, or 12-byte `RIFF....WEBP` header).

### `inspect(input) -> ForensicReport`

Synchronously parses container segments, endian-safe `"II"` / `"MM"` TIFF IFDs (`IFD0`, `ExifOffset`, `GPSInfo`, and `IFD1` JPEG preview thumbnails), XMP packets, text chunks, and trailing post-EOF bytes. Compressed PNG `zTXt`/`iTXt` chunks report `value: null` and `compressed: true`.

### `inspectAsync(input) -> Promise<ForensicReport>`

Identical to `inspect(input)`, except deflate-compressed PNG `zTXt` and `iTXt` chunks are inflated via standard `DecompressionStream('deflate')` with a strict **4 MB** decompressed size cap, updating `textChunks`, `xmp`, `isAiPrompt`, and `leakFlags`.

### `scrub(input, options?) -> ScrubResult`

Options:
- `preserveOrientation` (`boolean`, default `true`): Re-injects a minimal sole-`Orientation` block (`36B` JPEG `APP1`, `38B` PNG `eXIf` after `IHDR`, or `34B` WebP `EXIF` when `VP8X` is present) when input orientation is in `2..8`.
- `preserveColorProfile` (`boolean`, default `true`): Keeps ICC and HDR color chunks byte-for-byte. Set to `false` to strip color profiles as well.

Throws `TypeError('Unsupported image format')` if `detectFormat(input) === 'unknown'`.

Returns `{ data, format, orientationPreserved, colorProfilePreserved, beforeBytes, afterBytes, removedBytes, report }`.

### `verifyClean(input, options?) -> { clean: boolean, violations: string[] }`

Options:
- `allowOrientationOnly` (`boolean`, default `true`): Permits a sole `Orientation` (`0x0112`) EXIF tag. Set to `false` to reject any EXIF segment/chunk altogether.

### `crc32(bytes) -> number`

Computes the unsigned 32-bit IEEE 802.3 CRC32 checksum (`0xEDB88320`) using a precomputed 256-entry `Uint32Array` lookup table.

## License

[0BSD](./LICENSE)
