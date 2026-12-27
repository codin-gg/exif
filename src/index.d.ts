export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'unknown'

export type ContainerFormat = 'jpeg' | 'png' | 'webp'

export type Orientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8

export type LeakFlag =
  | 'gps'
  | 'ghost-thumb'
  | 'ai-prompt'
  | 'exif'
  | 'xmp'
  | 'iptc'
  | 'text'
  | 'trailing'

export interface SegmentInfo {
  kind: string
  offset: number
  length: number
  removable: boolean
  summary: string
}

export interface GpsInfo {
  lat: number
  lon: number
  altitude: number | null
  timestamp: string | null
  direction?: number
  speed?: number
  hPositioningError?: number
}

export interface ExifData {
  ifd0: Record<string, unknown>
  exifIfd: Record<string, unknown>
  gps: GpsInfo | null
}

export interface TextChunkInfo {
  chunkType: 'tEXt' | 'zTXt' | 'iTXt' | 'COM'
  key: string
  value: string | null
  compressed: boolean
  isAiPrompt: boolean
}

export interface ThumbnailInfo {
  format: 'jpeg'
  offset: number
  byteLength: number
  data: Uint8Array
}

export interface TrailingDataInfo {
  offset: number
  byteLength: number
}

export interface ForensicReport {
  format: ImageFormat
  byteLength: number
  orientation: Orientation | null
  hasColorProfile: boolean
  hasSensitiveMetadata: boolean
  leakFlags: LeakFlag[]
  segments: SegmentInfo[]
  exif: ExifData | null
  xmp: string | null
  textChunks: TextChunkInfo[]
  thumbnail: ThumbnailInfo | null
  trailingData: TrailingDataInfo | null
}

export interface ScrubOptions {
  preserveOrientation?: boolean
  preserveColorProfile?: boolean
}

export interface ScrubResult {
  data: Uint8Array
  format: ContainerFormat
  orientationPreserved: Orientation | null
  colorProfilePreserved: boolean
  beforeBytes: number
  afterBytes: number
  removedBytes: number
  report: ForensicReport
}

export interface VerifyCleanOptions {
  allowOrientationOnly?: boolean
}

export interface VerifyCleanResult {
  clean: boolean
  violations: string[]
}

export type BinaryInput = Uint8Array | ArrayBuffer | ArrayBufferView

export function crc32(bytes: BinaryInput): number
export function detectFormat(input: BinaryInput): ImageFormat
export function inspect(input: BinaryInput): ForensicReport
export function inspectAsync(input: BinaryInput): Promise<ForensicReport>
export function scrub(input: BinaryInput, options?: ScrubOptions): ScrubResult
export function verifyClean(input: BinaryInput, options?: VerifyCleanOptions): VerifyCleanResult
