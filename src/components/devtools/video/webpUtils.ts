export interface WebpMetadata {
  isValidWebp: boolean
  isAnimated: boolean
  width: number
  height: number
  frameCount: number
  durationSeconds: number
}

export interface DecodedFrame {
  data: Uint8Array
  durationSec: number
}

export interface DecodeWebpOptions {
  trimEnabled?: boolean
  trimStart?: number
  trimEnd?: number
  singleFrameDurationSec?: number
  onProgress?: (pct: number, statusText: string) => void
}

export interface DecodedWebpSequence {
  frames: DecodedFrame[]
  width: number
  height: number
  totalDurationSec: number
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i] ?? 0)
  }
  return out
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16)
}

/**
 * Inspects a WebP RIFF container buffer for dimensions, animation state, frame count, and duration.
 */
export function inspectWebpMetadata(buffer: ArrayBuffer): WebpMetadata {
  if (buffer.byteLength < 12) {
    return {
      isValidWebp: false,
      isAnimated: false,
      width: 0,
      height: 0,
      frameCount: 0,
      durationSeconds: 0
    }
  }

  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)

  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 4) !== 'WEBP') {
    return {
      isValidWebp: false,
      isAnimated: false,
      width: 0,
      height: 0,
      frameCount: 0,
      durationSeconds: 0
    }
  }

  let isAnimated = false
  let width = 0
  let height = 0
  let anmfCount = 0
  let totalDurationMs = 0

  let offset = 12
  while (offset + 8 <= bytes.length) {
    const chunkId = readAscii(bytes, offset, 4)
    const chunkSize = view.getUint32(offset + 4, true)
    const payload = offset + 8

    if (chunkSize > bytes.length - payload) {
      break
    }

    if (chunkId === 'VP8X' && chunkSize >= 10) {
      const flags = bytes[payload] ?? 0
      if ((flags & 0x02) !== 0) {
        isAnimated = true
      }
      width = readUint24LE(bytes, payload + 4) + 1
      height = readUint24LE(bytes, payload + 7) + 1
    } else if (chunkId === 'ANIM') {
      isAnimated = true
    } else if (chunkId === 'ANMF' && chunkSize >= 16) {
      isAnimated = true
      anmfCount++
      const rawDurMs = readUint24LE(bytes, payload + 12)
      totalDurationMs += rawDurMs > 0 ? rawDurMs : 100
    } else if (chunkId === 'VP8 ' && width === 0 && chunkSize >= 10) {
      if (
        bytes[payload + 3] === 0x9d &&
        bytes[payload + 4] === 0x01 &&
        bytes[payload + 5] === 0x2a
      ) {
        width = view.getUint16(payload + 6, true) & 0x3fff
        height = view.getUint16(payload + 8, true) & 0x3fff
      }
    } else if (chunkId === 'VP8L' && width === 0 && chunkSize >= 5 && bytes[payload] === 0x2f) {
      const bits = view.getUint32(payload + 1, true)
      width = (bits & 0x3fff) + 1
      height = ((bits >> 14) & 0x3fff) + 1
    }

    const step = 8 + chunkSize + (chunkSize % 2)
    if (step <= 0) {
      break
    }
    offset += step
  }

  return {
    isValidWebp: true,
    isAnimated,
    width,
    height,
    frameCount: Math.max(1, anmfCount),
    durationSeconds: totalDurationMs / 1000
  }
}

async function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) {
    throw new Error('Failed to serialize decoded WebP frame to PNG.')
  }
  return new Uint8Array(await blob.arrayBuffer())
}

/**
 * Decodes an animated or static WebP file into composited PNG frames and durations using WebCodecs.
 */
export async function decodeWebpToPngFrames(
  file: File,
  options: DecodeWebpOptions = {}
): Promise<DecodedWebpSequence> {
  const arrayBuffer = await file.arrayBuffer()
  const meta = inspectWebpMetadata(arrayBuffer)
  const canUseImageDecoder =
    typeof ImageDecoder !== 'undefined' &&
    (await ImageDecoder.isTypeSupported('image/webp').catch(() => false))

  const frames: DecodedFrame[] = []
  let width = meta.width
  let height = meta.height
  let totalDurationSec = 0

  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('Could not acquire 2D canvas context for WebP decoding.')
  }

  if (canUseImageDecoder) {
    const decoder = new ImageDecoder({ data: arrayBuffer, type: 'image/webp' })
    try {
      await decoder.tracks.ready
      const track = decoder.tracks.selectedTrack
      const totalFrames = Math.max(1, track?.frameCount ?? meta.frameCount ?? 1)
      const shouldTrim =
        Boolean(options.trimEnabled) &&
        (options.trimEnd ?? 0) > (options.trimStart ?? 0) &&
        totalFrames > 1
      const trimStart = options.trimStart ?? 0
      const trimEnd = options.trimEnd ?? Number.POSITIVE_INFINITY
      let elapsedSec = 0

      for (let i = 0; i < totalFrames; i++) {
        let result: ImageDecodeResult
        try {
          result = await decoder.decode({ frameIndex: i, completeFramesOnly: true })
        } catch (err) {
          if (i > 0 && err instanceof RangeError) {
            break
          }
          throw err
        }

        const { image } = result
        const frameW = image.displayWidth || width || 1
        const frameH = image.displayHeight || height || 1
        const rawDurSec =
          totalFrames === 1
            ? (options.singleFrameDurationSec ?? 3)
            : image.duration && image.duration > 0
              ? image.duration / 1_000_000
              : 0.1

        let effectiveDurSec = rawDurSec
        if (shouldTrim) {
          const frameStart = elapsedSec
          const frameEnd = elapsedSec + rawDurSec
          elapsedSec = frameEnd

          if (frameEnd <= trimStart) {
            image.close()
            continue
          }
          if (frameStart >= trimEnd) {
            image.close()
            break
          }
          effectiveDurSec = Math.max(
            0.01,
            Math.min(frameEnd, trimEnd) - Math.max(frameStart, trimStart)
          )
        }

        if (canvas.width !== frameW || canvas.height !== frameH) {
          canvas.width = frameW
          canvas.height = frameH
        }
        width = frameW
        height = frameH

        ctx.clearRect(0, 0, frameW, frameH)
        ctx.drawImage(image, 0, 0, frameW, frameH)
        image.close()

        const pngBytes = await canvasToPngBytes(canvas)
        frames.push({ data: pngBytes, durationSec: effectiveDurSec })
        totalDurationSec += effectiveDurSec

        options.onProgress?.(
          6 + Math.round(((i + 1) / totalFrames) * 29),
          `Decoding WebP frame ${i + 1}/${totalFrames}...`
        )
      }
    } finally {
      decoder.close()
    }
  } else {
    if (meta.isAnimated) {
      throw new Error(
        'Your browser does not support WebCodecs ImageDecoder required to decode animated WebP frames. Try Chrome, Edge, or Firefox 133+.'
      )
    }

    const bitmap = await createImageBitmap(file)
    try {
      const frameW = bitmap.width || width || 1
      const frameH = bitmap.height || height || 1
      canvas.width = frameW
      canvas.height = frameH
      width = frameW
      height = frameH

      ctx.clearRect(0, 0, frameW, frameH)
      ctx.drawImage(bitmap, 0, 0, frameW, frameH)

      const durationSec = options.singleFrameDurationSec ?? 3
      const pngBytes = await canvasToPngBytes(canvas)
      frames.push({ data: pngBytes, durationSec })
      totalDurationSec = durationSec
      options.onProgress?.(35, 'Decoded static WebP image')
    } finally {
      bitmap.close()
    }
  }

  if (frames.length === 0) {
    throw new Error('No frames found within the selected trim range.')
  }

  return { frames, width, height, totalDurationSec }
}

/**
 * Builds an FFmpeg ffconcat manifest from extracted frame filenames and per-frame durations.
 */
export function buildConcatManifest(frameNames: string[], durationsSec: number[]): string {
  if (frameNames.length === 0) {
    return 'ffconcat version 1.0\n'
  }

  const lines = ['ffconcat version 1.0']
  for (let i = 0; i < frameNames.length; i++) {
    const rawName = frameNames[i] ?? ''
    const escaped = rawName.replace(/'/g, "'\\''")
    const dur = Math.max(0.01, durationsSec[i] ?? 0.1)
    lines.push(`file '${escaped}'`)
    lines.push(`duration ${dur.toFixed(4)}`)
  }

  const last = (frameNames[frameNames.length - 1] ?? '').replace(/'/g, "'\\''")
  lines.push(`file '${last}'`)
  return `${lines.join('\n')}\n`
}
