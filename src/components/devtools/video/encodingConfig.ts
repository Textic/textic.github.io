export type QualityPreset = 'balanced' | 'high' | 'small' | 'remux'

export type ResolutionPreset =
  | 'original'
  | '1080p'
  | '720p'
  | '480p'
  | '360p'
  | '320px'
  | '240px'
  | '160px'
  | '128px'

export type GifDitherMode = 'bayer_low' | 'none' | 'bayer' | 'sierra2_4a'

export type CropMode = 'none' | 'square' | '16:9' | '9:16'

export type TargetSizePreset = 'none' | '256kb' | '512kb' | '1mb' | '2mb' | '8mb' | '10mb' | 'custom'

export interface GifMetadata {
  isValidGif: boolean
  width: number
  height: number
  frameCount: number
  durationSeconds: number
}

export interface EncodingOptions {
  targetFormat: string
  quality: QualityPreset
  resolution: ResolutionPreset
  audioMode: 'keep' | 'mute' | 'extract'
  hasNoAudio: boolean
  isAnimatedImage: boolean
  isWebpInput: boolean
  isGifInput: boolean
  isSingleFrame?: boolean
  trimEnabled: boolean
  trimStart: number
  trimEnd: number
  sourceDuration: number
  fps: number
  gifColors: number
  gifDither: GifDitherMode
  speed: number
  cropMode: CropMode
  targetSizePreset: TargetSizePreset
  customTargetKB: number
}

export interface EncodingAttemptConfig {
  label: string
  maxWidth?: number
  fps?: number
  gifColors?: number
  gifDither?: GifDitherMode
  webpQuality?: number
  videoBitrateKbps?: number
  audioBitrateKbps?: number
}

export const TARGET_SIZE_BYTES: Record<Exclude<TargetSizePreset, 'none' | 'custom'>, number> = {
  '256kb': 256 * 1024,
  '512kb': 512 * 1024,
  '1mb': 1024 * 1024,
  '2mb': 2 * 1024 * 1024,
  '8mb': 8 * 1024 * 1024,
  '10mb': 10 * 1024 * 1024
}

export const RESOLUTION_MAX_WIDTH: Record<Exclude<ResolutionPreset, 'original'>, number> = {
  '1080p': 1920,
  '720p': 1280,
  '480p': 854,
  '360p': 640,
  '320px': 320,
  '240px': 240,
  '160px': 160,
  '128px': 128
}

export const GIF_RESOLUTION_WIDTH: Record<ResolutionPreset, number> = {
  original: 480,
  '1080p': 1080,
  '720p': 720,
  '480p': 480,
  '360p': 360,
  '320px': 320,
  '240px': 240,
  '160px': 160,
  '128px': 128
}

const GIF_DITHER_FILTER: Record<GifDitherMode, string> = {
  none: 'dither=none',
  bayer_low: 'dither=bayer:bayer_scale=2',
  bayer: 'dither=bayer:bayer_scale=4',
  sierra2_4a: 'dither=sierra2_4a'
}

const GIF_QUALITY_DEFAULTS: Record<
  QualityPreset,
  { fps: number; colors: number; dither: GifDitherMode; maxW: number }
> = {
  high: { fps: 15, colors: 256, dither: 'sierra2_4a', maxW: 480 },
  balanced: { fps: 12, colors: 128, dither: 'bayer_low', maxW: 480 },
  small: { fps: 8, colors: 64, dither: 'bayer_low', maxW: 320 },
  remux: { fps: 12, colors: 128, dither: 'bayer_low', maxW: 480 }
}

const WEBP_QUALITY_DEFAULTS: Record<
  QualityPreset,
  { fps: number; qv: number; comp: string; defaultMaxW?: number }
> = {
  high: { fps: 20, qv: 85, comp: '4' },
  balanced: { fps: 15, qv: 75, comp: '4' },
  small: { fps: 10, qv: 55, comp: '5', defaultMaxW: 360 },
  remux: { fps: 15, qv: 75, comp: '4' }
}

export function resolveTargetBytes(preset: TargetSizePreset, customKB: number): number | null {
  if (preset === 'none') return null
  if (preset === 'custom') {
    const safeKb = Number.isFinite(customKB) ? Math.max(32, Math.round(customKB)) : 512
    return safeKb * 1024
  }
  return TARGET_SIZE_BYTES[preset]
}

/**
 * Inspects a GIF87a/GIF89a binary buffer for canvas dimensions, frame count, and total duration.
 */
export function inspectGifMetadata(buffer: ArrayBuffer): GifMetadata {
  if (buffer.byteLength < 13) {
    return { isValidGif: false, width: 0, height: 0, frameCount: 0, durationSeconds: 0 }
  }

  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)

  let sig = ''
  for (let i = 0; i < 6; i++) {
    sig += String.fromCharCode(bytes[i] ?? 0)
  }
  if (sig !== 'GIF87a' && sig !== 'GIF89a') {
    return { isValidGif: false, width: 0, height: 0, frameCount: 0, durationSeconds: 0 }
  }

  const width = view.getUint16(6, true)
  const height = view.getUint16(8, true)
  const packed = bytes[10] ?? 0

  let offset = 13
  if ((packed & 0x80) !== 0) {
    offset += 3 * (1 << ((packed & 0x07) + 1))
  }

  let frameCount = 0
  let totalDurationMs = 0
  let pendingDelayMs: number | null = null

  const skipSubBlocks = () => {
    while (offset < bytes.length) {
      const subSize = bytes[offset] ?? 0
      offset++
      if (subSize === 0) break
      offset += subSize
    }
  }

  while (offset < bytes.length) {
    const introducer = bytes[offset] ?? 0
    if (introducer === 0x3b) {
      break
    }

    if (introducer === 0x21) {
      const label = bytes[offset + 1] ?? 0
      offset += 2
      if (label === 0xf9 && (bytes[offset] ?? 0) === 4 && offset + 5 < bytes.length) {
        const delayCs = view.getUint16(offset + 2, true)
        pendingDelayMs = delayCs > 0 ? delayCs * 10 : 100
      }
      skipSubBlocks()
    } else if (introducer === 0x2c) {
      if (offset + 10 > bytes.length) break
      frameCount++
      totalDurationMs += pendingDelayMs ?? 100
      pendingDelayMs = null
      const imgPacked = bytes[offset + 9] ?? 0
      offset += 10
      if ((imgPacked & 0x80) !== 0) {
        offset += 3 * (1 << ((imgPacked & 0x07) + 1))
      }
      offset += 1 // LZW min code size
      skipSubBlocks()
    } else {
      break
    }
  }

  return {
    isValidGif: true,
    width,
    height,
    frameCount: Math.max(1, frameCount),
    durationSeconds: Number((totalDurationMs / 1000).toFixed(2))
  }
}

function getCropFilter(cropMode: CropMode): string | null {
  if (cropMode === 'square') return "crop='min(iw,ih)':'min(iw,ih)'"
  if (cropMode === '16:9') return "crop='min(iw,ih*16/9)':'min(ih,iw*9/16)'"
  if (cropMode === '9:16') return "crop='min(iw,ih*9/16)':'min(ih,iw*16/9)'"
  return null
}

/**
 * Returns the effective GIF parameters (width, fps, colors, dither) for an item before auto-fit overrides.
 */
export function resolveBaseGifSettings(opts: EncodingOptions): {
  maxWidth: number
  fps: number
  colors: number
  dither: GifDitherMode
} {
  const preset = GIF_QUALITY_DEFAULTS[opts.quality]
  const maxWidth =
    opts.resolution !== 'original' ? GIF_RESOLUTION_WIDTH[opts.resolution] : preset.maxW
  const fps = opts.fps > 0 ? opts.fps : preset.fps
  const colors = opts.gifColors > 0 ? opts.gifColors : preset.colors
  const dither = opts.gifDither || preset.dither
  return { maxWidth, fps, colors, dither }
}

/**
 * Returns the effective WebP parameters (width, fps, q:v, comp) for an item before auto-fit overrides.
 */
export function resolveBaseWebpSettings(opts: EncodingOptions): {
  maxWidth?: number
  fps: number
  qv: number
  comp: string
} {
  const preset = WEBP_QUALITY_DEFAULTS[opts.quality]
  const maxWidth =
    opts.resolution !== 'original' ? RESOLUTION_MAX_WIDTH[opts.resolution] : preset.defaultMaxW
  const fps = opts.fps > 0 ? opts.fps : preset.fps
  return { maxWidth, fps, qv: preset.qv, comp: preset.comp }
}

/**
 * Builds complete FFmpeg CLI arguments with accurate trimming, crop, speed, and compression settings.
 */
export function buildFfmpegArgs(
  inputPath: string,
  outputPath: string,
  opts: EncodingOptions,
  override?: EncodingAttemptConfig
): { args: string[]; summary: string } {
  const args: string[] = []
  const preFilters: string[] = []
  const outExt = opts.targetFormat
  const speed = opts.speed > 0 ? Math.min(2, Math.max(0.5, opts.speed)) : 1
  const hasTrim = opts.trimEnabled && opts.trimEnd > opts.trimStart + 0.05
  const trimDuration = hasTrim ? Number((opts.trimEnd - opts.trimStart).toFixed(3)) : 0

  // 1. Input & Accurate Trimming
  if (opts.isWebpInput) {
    // WebP frames are already trimmed during WebCodecs frame extraction
    args.push('-f', 'concat', '-safe', '0', '-i', inputPath)
    if (speed !== 1) {
      preFilters.push(`setpts=PTS/${speed}`)
    }
  } else if (opts.isGifInput) {
    // GIF demuxer does not reliably support input-side -ss/-to; use frame-accurate trim filter
    args.push('-i', inputPath)
    if (hasTrim) {
      preFilters.push(
        `trim=start=${opts.trimStart.toFixed(3)}:end=${opts.trimEnd.toFixed(3)}`,
        `setpts=(PTS-STARTPTS)/${speed}`
      )
    } else if (speed !== 1) {
      preFilters.push(`setpts=PTS/${speed}`)
    }
  } else {
    // Standard video containers: input-side -ss + exact output-side -t (adjusted for speed)
    if (hasTrim) {
      args.push('-ss', opts.trimStart.toFixed(3))
    }
    args.push('-i', inputPath)
    if (hasTrim) {
      const outDuration = Math.max(0.05, Number((trimDuration / speed).toFixed(3)))
      args.push('-t', String(outDuration))
    }
    if (speed !== 1) {
      preFilters.push(`setpts=PTS/${speed}`)
    }
  }

  const cropFilter = getCropFilter(opts.cropMode)
  if (cropFilter) {
    preFilters.push(cropFilter)
  }

  // 2. Output Pipeline
  if (outExt === 'gif') {
    const base = resolveBaseGifSettings(opts)
    const maxW = override?.maxWidth ?? base.maxWidth
    const fps = override?.fps ?? base.fps
    const colors = override?.gifColors ?? base.colors
    const dither = override?.gifDither ?? base.dither
    const ditherSpec = GIF_DITHER_FILTER[dither]
    const statsMode = opts.isSingleFrame ? 'full' : 'diff'

    const chainParts = [
      ...preFilters,
      `fps=${fps}`,
      `scale='min(${maxW},iw)':-1:flags=lanczos`,
      'split[s0][s1]'
    ]
    const vf = `${chainParts.join(',')};[s0]palettegen=max_colors=${colors}:stats_mode=${statsMode}:reserve_transparent=1[p];[s1][p]paletteuse=${ditherSpec}:diff_mode=rectangle`

    args.push('-vf', vf, '-loop', '0', '-an', outputPath)
    return {
      args,
      summary: `${maxW}px · ${fps} fps · ${colors} colors · dither:${dither}`
    }
  }

  if (outExt === 'webp') {
    const base = resolveBaseWebpSettings(opts)
    const maxW = override?.maxWidth ?? base.maxWidth
    const fps = override?.fps ?? base.fps
    const qv = override?.webpQuality ?? base.qv
    const comp = base.comp

    const vfParts = [...preFilters, `fps=${fps}`]
    if (maxW !== undefined) {
      vfParts.push(`scale='min(${maxW},iw)':-1:flags=lanczos`)
    }

    args.push(
      '-vf',
      vfParts.join(','),
      '-c:v',
      'libwebp_anim',
      '-lossless',
      '0',
      '-compression_level',
      comp,
      '-q:v',
      String(qv),
      '-loop',
      '0',
      '-an',
      outputPath
    )
    return {
      args,
      summary: `${maxW ? `${maxW}px` : 'orig'} · ${fps} fps · q:${qv}`
    }
  }

  if (['mp3', 'wav', 'aac'].includes(outExt)) {
    args.push('-vn')
    if (speed !== 1) {
      args.push('-af', `atempo=${speed}`)
    }
    if (outExt === 'mp3') {
      args.push('-c:a', 'libmp3lame', '-q:a', '2')
    } else if (outExt === 'wav') {
      args.push('-c:a', 'pcm_s16le')
    } else if (outExt === 'aac') {
      args.push('-c:a', 'aac', '-b:a', '192k')
    }
    args.push(outputPath)
    return { args, summary: `${outExt.toUpperCase()} audio` }
  }

  // Standard video containers (MP4, WebM, MOV, MKV, AVI)
  const canRemux =
    opts.quality === 'remux' &&
    !opts.isWebpInput &&
    !opts.isAnimatedImage &&
    opts.resolution === 'original' &&
    opts.cropMode === 'none' &&
    speed === 1 &&
    opts.fps === 0 &&
    !override?.videoBitrateKbps &&
    !override?.maxWidth

  const effectiveQuality: QualityPreset =
    opts.quality === 'remux' && !canRemux ? 'balanced' : opts.quality

  const includeAudio = !opts.hasNoAudio && opts.audioMode !== 'mute'
  if (!includeAudio) {
    args.push('-an')
  } else if (speed !== 1) {
    args.push('-af', `atempo=${speed}`)
  }

  if (effectiveQuality === 'remux') {
    args.push('-c', 'copy', outputPath)
    return { args, summary: 'Stream copy (remux)' }
  }

  const maxW =
    override?.maxWidth ??
    (opts.resolution !== 'original' ? RESOLUTION_MAX_WIDTH[opts.resolution] : undefined)
  const scaleFilter =
    maxW !== undefined
      ? `scale='trunc(min(${maxW},iw)/2)*2':-2`
      : 'scale=trunc(iw/2)*2:trunc(ih/2)*2'

  const vfParts = [...preFilters]
  const outFps = override?.fps ?? opts.fps
  if (outFps > 0) {
    vfParts.push(`fps=${outFps}`)
  }
  vfParts.push(scaleFilter)
  args.push('-vf', vfParts.join(','))

  const targetVideoKbps = override?.videoBitrateKbps
  const targetAudioKbps = override?.audioBitrateKbps

  if (['mp4', 'mov', 'mkv'].includes(outExt)) {
    if (targetVideoKbps) {
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-b:v',
        `${targetVideoKbps}k`,
        '-maxrate',
        `${Math.round(targetVideoKbps * 1.25)}k`,
        '-bufsize',
        `${Math.round(targetVideoKbps * 2)}k`,
        '-pix_fmt',
        'yuv420p'
      )
    } else {
      const crf = effectiveQuality === 'high' ? '19' : effectiveQuality === 'small' ? '30' : '23'
      args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', crf, '-pix_fmt', 'yuv420p')
    }
    if (outExt === 'mp4') {
      args.push('-movflags', '+faststart')
    }
    if (includeAudio) {
      const audioKbps =
        targetAudioKbps ?? (effectiveQuality === 'high' ? 160 : effectiveQuality === 'small' ? 96 : 128)
      args.push('-c:a', 'aac', '-b:a', `${audioKbps}k`)
    }
  } else if (outExt === 'webm') {
    if (targetVideoKbps) {
      args.push(
        '-c:v',
        'libvpx',
        '-b:v',
        `${targetVideoKbps}k`,
        '-maxrate',
        `${Math.round(targetVideoKbps * 1.25)}k`,
        '-bufsize',
        `${Math.round(targetVideoKbps * 2)}k`,
        '-pix_fmt',
        'yuv420p'
      )
    } else {
      const crf = effectiveQuality === 'high' ? '25' : effectiveQuality === 'small' ? '36' : '30'
      args.push('-c:v', 'libvpx', '-crf', crf, '-b:v', '1M', '-pix_fmt', 'yuv420p')
    }
    if (includeAudio) {
      args.push('-c:a', 'libvorbis')
      if (targetAudioKbps) {
        args.push('-b:a', `${targetAudioKbps}k`)
      }
    }
  } else if (outExt === 'avi') {
    args.push('-c:v', 'mpeg4', '-vtag', 'xvid', '-pix_fmt', 'yuv420p')
    if (targetVideoKbps) {
      args.push(
        '-b:v',
        `${targetVideoKbps}k`,
        '-maxrate',
        `${Math.round(targetVideoKbps * 1.25)}k`,
        '-bufsize',
        `${Math.round(targetVideoKbps * 2)}k`
      )
    }
    if (includeAudio) {
      args.push('-c:a', 'mp3')
      if (targetAudioKbps) {
        args.push('-b:a', `${targetAudioKbps}k`)
      }
    }
  }

  args.push(outputPath)
  const parts = [maxW ? `${maxW}px` : 'orig']
  if (outFps > 0) parts.push(`${outFps} fps`)
  if (targetVideoKbps) parts.push(`${targetVideoKbps} kbps`)
  return { args, summary: parts.join(' · ') }
}

/**
 * Progressive optimization ladder to fit an animated GIF under a byte budget.
 * Filters out steps that would not tighten beyond the initial pass parameters.
 */
export function getGifOptimizationLadder(
  currentMaxW: number,
  currentFps: number,
  currentColors: number,
  currentDither: GifDitherMode = 'bayer_low'
): EncodingAttemptConfig[] {
  const rawSteps: Array<Required<Pick<EncodingAttemptConfig, 'label' | 'maxWidth' | 'fps' | 'gifColors' | 'gifDither'>>> = [
    {
      label: 'Compact (320px · 10 fps · 64c)',
      maxWidth: Math.min(currentMaxW, 320),
      fps: Math.min(currentFps, 10),
      gifColors: Math.min(currentColors, 64),
      gifDither: currentDither === 'none' ? 'none' : 'bayer_low'
    },
    {
      label: 'Discord Fit (240px · 8 fps · 48c)',
      maxWidth: Math.min(currentMaxW, 240),
      fps: Math.min(currentFps, 8),
      gifColors: Math.min(currentColors, 48),
      gifDither: 'none'
    },
    {
      label: 'Tight Fit (200px · 7 fps · 32c)',
      maxWidth: Math.min(currentMaxW, 200),
      fps: Math.min(currentFps, 7),
      gifColors: Math.min(currentColors, 32),
      gifDither: 'none'
    },
    {
      label: 'Mini Fit (160px · 6 fps · 32c)',
      maxWidth: Math.min(currentMaxW, 160),
      fps: Math.min(currentFps, 6),
      gifColors: Math.min(currentColors, 32),
      gifDither: 'none'
    },
    {
      label: 'Emoji Fit (128px · 5 fps · 24c)',
      maxWidth: Math.min(currentMaxW, 128),
      fps: Math.min(currentFps, 5),
      gifColors: Math.min(currentColors, 24),
      gifDither: 'none'
    },
    {
      label: 'Ultra Micro (96px · 4 fps · 16c)',
      maxWidth: Math.min(currentMaxW, 96),
      fps: Math.min(currentFps, 4),
      gifColors: Math.min(currentColors, 16),
      gifDither: 'none'
    }
  ]

  const filtered: EncodingAttemptConfig[] = []
  let prevW = currentMaxW
  let prevFps = currentFps
  let prevColors = currentColors
  let prevDither: GifDitherMode = currentDither

  for (const step of rawSteps) {
    const tightens =
      step.maxWidth < prevW ||
      step.fps < prevFps ||
      step.gifColors < prevColors ||
      (prevDither !== 'none' && step.gifDither === 'none')
    if (!tightens) continue
    filtered.push(step)
    prevW = step.maxWidth
    prevFps = step.fps
    prevColors = step.gifColors
    prevDither = step.gifDither
  }

  return filtered
}

/**
 * Progressive optimization ladder to fit an animated WebP under a byte budget.
 * Filters out steps that would not tighten beyond the initial pass parameters.
 */
export function getWebpOptimizationLadder(
  currentMaxW: number,
  currentFps: number,
  currentQ = 75
): EncodingAttemptConfig[] {
  const rawSteps: Array<Required<Pick<EncodingAttemptConfig, 'label' | 'maxWidth' | 'fps' | 'webpQuality'>>> = [
    {
      label: 'Compact WebP (360px · 12 fps · q55)',
      maxWidth: Math.min(currentMaxW, 360),
      fps: Math.min(currentFps, 12),
      webpQuality: Math.min(currentQ, 55)
    },
    {
      label: 'Discord WebP (280px · 10 fps · q45)',
      maxWidth: Math.min(currentMaxW, 280),
      fps: Math.min(currentFps, 10),
      webpQuality: Math.min(currentQ, 45)
    },
    {
      label: 'Tight WebP (220px · 8 fps · q35)',
      maxWidth: Math.min(currentMaxW, 220),
      fps: Math.min(currentFps, 8),
      webpQuality: Math.min(currentQ, 35)
    },
    {
      label: 'Mini WebP (160px · 6 fps · q25)',
      maxWidth: Math.min(currentMaxW, 160),
      fps: Math.min(currentFps, 6),
      webpQuality: Math.min(currentQ, 25)
    },
    {
      label: 'Emoji WebP (128px · 5 fps · q18)',
      maxWidth: Math.min(currentMaxW, 128),
      fps: Math.min(currentFps, 5),
      webpQuality: Math.min(currentQ, 18)
    }
  ]

  const filtered: EncodingAttemptConfig[] = []
  let prevW = currentMaxW
  let prevFps = currentFps
  let prevQ = currentQ

  for (const step of rawSteps) {
    const tightens = step.maxWidth < prevW || step.fps < prevFps || step.webpQuality < prevQ
    if (!tightens) continue
    filtered.push(step)
    prevW = step.maxWidth
    prevFps = step.fps
    prevQ = step.webpQuality
  }

  return filtered
}

/**
 * Computes an appropriate initial ladder index based on how far Pass 1 exceeded the target budget.
 */
export function pickInitialLadderIndex(
  actualBytes: number,
  targetBytes: number,
  ladderLength: number
): number {
  if (ladderLength <= 1 || targetBytes <= 0) return 0
  const ratio = actualBytes / targetBytes
  if (ratio >= 10) return Math.min(2, ladderLength - 1)
  if (ratio >= 4) return Math.min(1, ladderLength - 1)
  return 0
}

/**
 * Computes video and audio target bitrates (plus safe maxWidth cap for low bitrates) for a byte budget.
 */
export function computeVideoTargetBitrate(
  targetBytes: number,
  durationSec: number,
  includeAudio: boolean
): { videoBitrateKbps: number; audioBitrateKbps: number; maxWidth?: number } {
  const safeDur = Math.max(0.5, durationSec)
  const totalBits = targetBytes * 8 * 0.88 // 12% container + muxer headroom
  const audioBitrateKbps = includeAudio ? (targetBytes <= 2 * 1024 * 1024 ? 64 : 96) : 0
  const audioBps = audioBitrateKbps * 1000
  const rawVideoKbps = Math.floor((totalBits / safeDur - audioBps) / 1000)
  const videoBitrateKbps = Math.max(80, rawVideoKbps)

  let maxWidth: number | undefined
  if (videoBitrateKbps < 140) maxWidth = 240
  else if (videoBitrateKbps < 260) maxWidth = 360
  else if (videoBitrateKbps < 500) maxWidth = 480

  return { videoBitrateKbps, audioBitrateKbps, maxWidth }
}
