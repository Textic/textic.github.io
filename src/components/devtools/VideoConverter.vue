<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { FFmpeg } from '@ffmpeg/ffmpeg'
import { fetchFile, toBlobURL } from '@ffmpeg/util'
import { useToast } from '@/composables/useToast'
import {
  inspectWebpMetadata,
  decodeWebpToPngFrames,
  buildConcatManifest
} from './video/webpUtils'
import {
  inspectGifMetadata,
  resolveTargetBytes,
  resolveBaseGifSettings,
  resolveBaseWebpSettings,
  buildFfmpegArgs,
  getGifOptimizationLadder,
  getWebpOptimizationLadder,
  pickInitialLadderIndex,
  computeVideoTargetBitrate,
  type QualityPreset,
  type ResolutionPreset,
  type GifDitherMode,
  type CropMode,
  type TargetSizePreset,
  type EncodingOptions,
  type EncodingAttemptConfig
} from './video/encodingConfig'

const { showToast } = useToast()

export interface VideoFormatDef {
  value: string
  label: string
  ext: string
  mime: string
  category: 'video' | 'audio' | 'animation'
  icon: string
  desc: string
}

export interface VideoItem {
  id: string
  file: File
  name: string
  originalSize: number
  originalExt: string
  previewUrl: string
  duration: number
  width: number
  height: number
  targetFormat: string
  quality: QualityPreset
  resolution: ResolutionPreset
  audioMode: 'keep' | 'mute' | 'extract'
  trimEnabled: boolean
  trimStart: number
  trimEnd: number
  fps: number
  gifColors: number
  gifDither: GifDitherMode
  speed: number
  cropMode: CropMode
  targetSizePreset: TargetSizePreset
  customTargetKB: number
  isAnimatedImage: boolean
  hasNoAudio: boolean
  frameCount?: number
  status: 'idle' | 'converting' | 'done' | 'error'
  progress: number
  statusDetail?: string
  resultNote?: string
  targetSizeExceeded?: boolean
  convertedBlob?: Blob
  convertedUrl?: string
  convertedSize?: number
  errorMessage?: string
}

const VIDEO_FORMATS: VideoFormatDef[] = [
  // Video Containers
  { value: 'mp4', label: 'MP4 (H.264)', ext: '.mp4', mime: 'video/mp4', category: 'video', icon: '🎬', desc: 'Universal compatibility across all devices' },
  { value: 'webm', label: 'WebM (VP9)', ext: '.webm', mime: 'video/webm', category: 'video', icon: '🌐', desc: 'Lightweight format optimized for web' },
  { value: 'mov', label: 'MOV (QuickTime)', ext: '.mov', mime: 'video/quicktime', category: 'video', icon: '🍏', desc: 'Apple QuickTime video format' },
  { value: 'mkv', label: 'MKV (Matroska)', ext: '.mkv', mime: 'video/x-matroska', category: 'video', icon: '📦', desc: 'Flexible container for multiple tracks' },
  { value: 'avi', label: 'AVI (Xvid)', ext: '.avi', mime: 'video/x-msvideo', category: 'video', icon: '📼', desc: 'Standard Windows legacy container' },
  // Animation
  { value: 'gif', label: 'GIF Animation', ext: '.gif', mime: 'image/gif', category: 'animation', icon: '🎞️', desc: 'High-quality 2-pass palette animated GIF' },
  { value: 'webp', label: 'WebP Animation', ext: '.webp', mime: 'image/webp', category: 'animation', icon: '🖼️', desc: 'Crisp animated WebP with alpha & smaller size than GIF' },
  // Audio Extraction
  { value: 'mp3', label: 'MP3 Audio', ext: '.mp3', mime: 'audio/mpeg', category: 'audio', icon: '🎵', desc: 'Extract track to universal MP3 audio' },
  { value: 'wav', label: 'WAV Lossless', ext: '.wav', mime: 'audio/wav', category: 'audio', icon: '🔊', desc: 'Uncompressed CD-quality PCM audio' },
  { value: 'aac', label: 'AAC Audio', ext: '.aac', mime: 'audio/aac', category: 'audio', icon: '🎧', desc: 'High-efficiency digital audio track' }
]

// Queue State
const queue = ref<VideoItem[]>([])
const selectedItemId = ref<string | null>(null)
const isDragging = ref(false)
const dragCounter = ref(0)
const fileInputRef = ref<HTMLInputElement | null>(null)
const videoPlayerRef = ref<HTMLVideoElement | null>(null)

// Engine State
type EngineStatus = 'unloaded' | 'loading' | 'ready' | 'error'
const engineStatus = ref<EngineStatus>('unloaded')
const engineStatusText = ref('Standby • Loads on demand')
const showLogs = ref(false)
const terminalLogs = ref<string[]>([])

// FFmpeg Singleton
let ffmpegInstance: FFmpeg | null = null

// Selected Video Item
const selectedItem = computed(() => {
  if (!selectedItemId.value) return queue.value[0] || null
  return queue.value.find(item => item.id === selectedItemId.value) || queue.value[0] || null
})

// Format File Size
const formatFileSize = (bytes?: number): string => {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

// Format Time (seconds to mm:ss or hh:mm:ss, preserving tenths when fractional)
const formatTime = (seconds: number): string => {
  if (!seconds || isNaN(seconds) || seconds <= 0) return '00:00'
  if (seconds < 1) return `${seconds.toFixed(1)}s`
  const hasFrac = Math.abs(seconds - Math.round(seconds)) >= 0.05
  const whole = Math.floor(seconds)
  const tenths = Math.floor((seconds - whole) * 10)
  const hrs = Math.floor(whole / 3600)
  const mins = Math.floor((whole % 3600) / 60)
  const secs = whole % 60
  const fracStr = hasFrac ? `.${tenths}` : ''
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}${fracStr}`
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}${fracStr}`
}

// Initialize FFmpeg WebAssembly Engine (Single-threaded for 100% GitHub Pages compatibility)
const ensureEngine = async (): Promise<FFmpeg> => {
  if (ffmpegInstance && engineStatus.value === 'ready') {
    return ffmpegInstance
  }

  try {
    engineStatus.value = 'loading'
    engineStatusText.value = 'Fetching FFmpeg WebAssembly core (~25 MB, cached locally)...'

    const ffmpeg = new FFmpeg()
    ffmpegInstance = ffmpeg

    // Listen to logs
    ffmpeg.on('log', ({ message }) => {
      terminalLogs.value.push(message)
      if (terminalLogs.value.length > 250) {
        terminalLogs.value.shift()
      }
    })

    // Listen to progress
    ffmpeg.on('progress', ({ progress }) => {
      const current = queue.value.find(i => i.status === 'converting') || selectedItem.value
      if (current && current.status === 'converting') {
        const normalized = Math.max(0, Math.min(1, progress > 1 ? progress / 100 : progress))
        const isWebpInput = current.originalExt === 'webp' || current.file.type === 'image/webp'
        const rawPct = isWebpInput
          ? 35 + Math.round(normalized * 64)
          : Math.round(normalized * 99)
        const pct = Math.min(99, Math.max(current.progress, rawPct, 1))
        current.progress = pct
      }
    })

    // Multi-CDN fallback for reliability
    const coreBaseUrls = [
      'https://unpkg.com/@ffmpeg/core@0.12.6/dist/esm',
      'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/esm'
    ]

    let loadError: unknown = null
    for (const baseURL of coreBaseUrls) {
      try {
        engineStatusText.value = `Loading core from ${new URL(baseURL).hostname}...`
        await ffmpeg.load({
          coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, 'text/javascript'),
          wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, 'application/wasm')
        })
        loadError = null
        break
      } catch (err) {
        loadError = err
        console.warn(`Failed loading FFmpeg core from ${baseURL}, trying fallback...`, err)
      }
    }

    if (loadError) {
      throw loadError
    }

    engineStatus.value = 'ready'
    engineStatusText.value = 'WebAssembly Engine Ready'
    showToast('FFmpeg WebAssembly engine loaded successfully!', 'success')
    return ffmpeg
  } catch (err) {
    engineStatus.value = 'error'
    engineStatusText.value = 'Failed to load FFmpeg engine'
    console.error('FFmpeg engine load failed:', err)
    showToast('Could not initialize FFmpeg WebAssembly engine. Check your internet connection.', 'error')
    throw err
  }
}

// Add Video Files to Queue
const addFiles = (files: FileList | File[]) => {
  const allowedExts = /\.(mp4|mov|webm|mkv|avi|flv|wmv|m4v|ts|3gp|ogv|gif|webp)$/i
  let count = 0

  Array.from(files).forEach((file) => {
    const isSupportedType =
      file.type.startsWith('video/') ||
      file.type === 'image/webp' ||
      file.type === 'image/gif'
    if (!isSupportedType && !file.name.match(allowedExts)) {
      return
    }

    const extMatch = file.name.match(/\.([a-z0-9]+)$/i)
    const ext = (extMatch && extMatch[1]) ? extMatch[1].toLowerCase() : 'mp4'
    const previewUrl = URL.createObjectURL(file)
    const isWebp = ext === 'webp' || file.type === 'image/webp'
    const isGif = ext === 'gif' || file.type === 'image/gif'
    const isAnimatedImage = isWebp || isGif

    // Suggest logical default target format
    let defaultTarget = 'mp4'
    if (ext === 'mp4') defaultTarget = 'webm'
    else if (ext === 'webm' || ext === 'mov' || isAnimatedImage) defaultTarget = 'mp4'

    const newItem: VideoItem = {
      id: `${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
      file,
      name: file.name,
      originalSize: file.size,
      originalExt: ext,
      previewUrl,
      duration: 0,
      width: 0,
      height: 0,
      targetFormat: defaultTarget,
      quality: 'balanced',
      resolution: 'original',
      audioMode: isAnimatedImage ? 'mute' : 'keep',
      trimEnabled: false,
      trimStart: 0,
      trimEnd: 0,
      fps: 0,
      gifColors: 0,
      gifDither: 'bayer_low',
      speed: 1,
      cropMode: 'none',
      targetSizePreset: 'none',
      customTargetKB: 512,
      isAnimatedImage,
      hasNoAudio: isAnimatedImage,
      status: 'idle',
      progress: 0
    }

    queue.value.push(newItem)
    count++

    if (!selectedItemId.value) {
      selectedItemId.value = newItem.id
    }

    if (isWebp) {
      void file.arrayBuffer().then((buf) => {
        const meta = inspectWebpMetadata(buf)
        const target = queue.value.find(i => i.id === newItem.id)
        if (!target || !meta.isValidWebp) return

        if (meta.width > 0 && !target.width) target.width = meta.width
        if (meta.height > 0 && !target.height) target.height = meta.height
        target.frameCount = meta.frameCount

        if (meta.isAnimated && meta.durationSeconds > 0) {
          target.duration = Number(meta.durationSeconds.toFixed(2))
          if (!target.trimEnd || target.trimEnd === 0) {
            target.trimEnd = target.duration
          }
        }
      }).catch(() => {})
    } else if (isGif) {
      void file.arrayBuffer().then((buf) => {
        const meta = inspectGifMetadata(buf)
        const target = queue.value.find(i => i.id === newItem.id)
        if (!target || !meta.isValidGif) return

        if (meta.width > 0 && !target.width) target.width = meta.width
        if (meta.height > 0 && !target.height) target.height = meta.height
        target.frameCount = meta.frameCount

        if (meta.durationSeconds > 0) {
          target.duration = meta.durationSeconds
          if (!target.trimEnd || target.trimEnd === 0) {
            target.trimEnd = target.duration
          }
        }
      }).catch(() => {})
    }
  })

  if (count > 0) {
    showToast(`${count} file${count > 1 ? 's' : ''} added to Video Studio`, 'success')
  } else {
    showToast('Please select valid video or animation files (MP4, MOV, WebM, MKV, AVI, WebP, GIF, etc.)', 'error')
  }
}

// Image Preview Loaded Metadata (WebP / GIF)
const onImagePreviewLoad = (item: VideoItem, e: Event) => {
  const img = e.target as HTMLImageElement
  if (img) {
    if (!item.width && img.naturalWidth) item.width = img.naturalWidth
    if (!item.height && img.naturalHeight) item.height = img.naturalHeight
  }
}

// Target Format Selector (guards remux preset on animated images / animation outputs)
const selectTargetFormat = (item: VideoItem, fmt: VideoFormatDef) => {
  if (fmt.category === 'audio' && item.hasNoAudio) return
  item.targetFormat = fmt.value
  if (item.quality === 'remux' && !canUseRemux(item)) {
    item.quality = 'balanced'
  }
}

// Check if stream-copy remux is compatible with current settings
const canUseRemux = (item: VideoItem): boolean =>
  !item.isAnimatedImage &&
  !['gif', 'webp', 'mp3', 'wav', 'aac'].includes(item.targetFormat) &&
  item.resolution === 'original' &&
  item.cropMode === 'none' &&
  item.speed === 1 &&
  item.fps === 0 &&
  item.targetSizePreset === 'none'

// One-click optimization presets (Discord GIF / Emoji / Compact WebP / Discord Video)
const applyQuickPreset = (
  item: VideoItem,
  presetId: 'discord-gif-512' | 'discord-emoji-256' | 'compact-webp-512' | 'discord-video-10mb'
) => {
  if (presetId === 'discord-gif-512') {
    item.targetFormat = 'gif'
    item.quality = 'small'
    item.resolution = '320px'
    item.targetSizePreset = '512kb'
    item.fps = 0
    item.gifColors = 0
    item.gifDither = 'bayer_low'
    item.cropMode = 'none'
    showToast('Applied preset: Discord GIF ≤ 512 KB (auto-fit enabled)', 'info')
  } else if (presetId === 'discord-emoji-256') {
    item.targetFormat = 'gif'
    item.quality = 'small'
    item.resolution = '128px'
    item.targetSizePreset = '256kb'
    item.cropMode = 'square'
    item.fps = 0
    item.gifColors = 0
    item.gifDither = 'none'
    showToast('Applied preset: Discord Emoji 1:1 ≤ 256 KB', 'info')
  } else if (presetId === 'compact-webp-512') {
    item.targetFormat = 'webp'
    item.quality = 'small'
    item.resolution = '320px'
    item.targetSizePreset = '512kb'
    item.fps = 0
    item.cropMode = 'none'
    showToast('Applied preset: Compact WebP Animation ≤ 512 KB', 'info')
  } else if (presetId === 'discord-video-10mb') {
    item.targetFormat = 'mp4'
    item.quality = 'small'
    item.resolution = '720p'
    item.targetSizePreset = '10mb'
    item.fps = 0
    item.cropMode = 'none'
    showToast('Applied preset: Discord Video MP4 ≤ 10 MB', 'info')
  }
}

// Video Player Loaded Metadata
const onVideoMetadata = (item: VideoItem, e: Event) => {
  const vid = e.target as HTMLVideoElement
  if (vid) {
    item.duration = Number((vid.duration || 0).toFixed(2))
    item.width = vid.videoWidth || 0
    item.height = vid.videoHeight || 0
    if (!item.trimEnd || item.trimEnd === 0) {
      item.trimEnd = item.duration
    }
  }
}

// Ensure sensible default trim range when enabling trim toggle
const onTrimToggle = (item: VideoItem) => {
  if (item.trimEnabled && (!item.trimEnd || item.trimEnd <= item.trimStart)) {
    item.trimEnd = item.duration > 0 ? item.duration : 3
  }
}

// Quick Trim Duration Helpers
const applyQuickTrim = (item: VideoItem, maxSeconds: number | null) => {
  if (maxSeconds === null) {
    item.trimStart = 0
    item.trimEnd = item.duration || 0
    item.trimEnabled = false
    return
  }
  item.trimEnabled = true
  item.trimStart = 0
  item.trimEnd =
    item.duration > 0 ? Number(Math.min(item.duration, maxSeconds).toFixed(2)) : maxSeconds
}

// Set Trim Point from Current Video Time (0.1s precision)
const setTrimPoint = (point: 'start' | 'end') => {
  if (!selectedItem.value || !videoPlayerRef.value) return
  const current = Number(videoPlayerRef.value.currentTime.toFixed(1))
  if (point === 'start') {
    selectedItem.value.trimStart = current
    if (selectedItem.value.trimEnd <= current) {
      const fallbackEnd = selectedItem.value.duration > 0 ? selectedItem.value.duration : current + 3
      selectedItem.value.trimEnd = Number(Math.min(fallbackEnd, current + 3).toFixed(1))
    }
    showToast(`Trim start set to ${formatTime(current)}`, 'info')
  } else {
    selectedItem.value.trimEnd = Number(Math.max(selectedItem.value.trimStart + 0.2, current).toFixed(1))
    showToast(`Trim end set to ${formatTime(selectedItem.value.trimEnd)}`, 'info')
  }
}

// Main Video Conversion Runner (with accurate trimming & target-size auto-fit)
const convertItem = async (item: VideoItem) => {
  if (item.status === 'converting') return

  const tempFiles: string[] = []
  let activeFfmpeg: FFmpeg | null = null

  try {
    if (item.hasNoAudio && ['mp3', 'wav', 'aac'].includes(item.targetFormat)) {
      throw new Error('Animated WebP and GIF files do not contain an audio track.')
    }

    item.status = 'converting'
    item.progress = 5
    item.errorMessage = undefined
    item.resultNote = undefined
    item.targetSizeExceeded = false
    item.statusDetail = 'Preparing media input...'

    const inExt = item.originalExt || 'mp4'
    const outExt = item.targetFormat
    const outName = `output_${item.id}.${outExt}`
    const isWebpInput = inExt === 'webp' || item.file.type === 'image/webp'
    const isGifInput = inExt === 'gif' || item.file.type === 'image/gif'

    let inputPath = ''

    if (isWebpInput) {
      // 1a. Decode animated/static WebP into PNG frames in-browser (FFmpeg lacks native WebP anim decode)
      const sequence = await decodeWebpToPngFrames(item.file, {
        trimEnabled: item.trimEnabled,
        trimStart: item.trimStart,
        trimEnd: item.trimEnd,
        singleFrameDurationSec: ['gif', 'webp'].includes(outExt) ? 0.1 : 3,
        onProgress: (pct, statusText) => {
          item.progress = pct
          item.statusDetail = statusText
          engineStatusText.value = statusText
        }
      })

      activeFfmpeg = await ensureEngine()
      item.statusDetail = `Writing ${sequence.frames.length} decoded frames to memory FS...`
      engineStatusText.value = item.statusDetail

      const frameNames: string[] = []
      const durations: number[] = []

      for (let idx = 0; idx < sequence.frames.length; idx++) {
        const frame = sequence.frames[idx]
        if (!frame) continue
        const frameName = `webp_${item.id}_${String(idx).padStart(6, '0')}.png`
        await activeFfmpeg.writeFile(frameName, frame.data)
        tempFiles.push(frameName)
        frameNames.push(frameName)
        durations.push(frame.durationSec)
      }

      const concatName = `concat_${item.id}.txt`
      const manifest = buildConcatManifest(frameNames, durations)
      await activeFfmpeg.writeFile(concatName, new TextEncoder().encode(manifest))
      tempFiles.push(concatName)
      inputPath = concatName
    } else {
      // 1b. Standard Video or GIF input
      activeFfmpeg = await ensureEngine()
      const inName = `input_${item.id}.${inExt}`
      item.statusDetail = `Writing ${item.name} to memory FS...`
      engineStatusText.value = item.statusDetail
      await activeFfmpeg.writeFile(inName, await fetchFile(item.file))
      tempFiles.push(inName)
      inputPath = inName
    }

    tempFiles.push(outName)

    const encOpts: EncodingOptions = {
      targetFormat: outExt,
      quality: item.quality,
      resolution: item.resolution,
      audioMode: item.audioMode,
      hasNoAudio: item.hasNoAudio,
      isAnimatedImage: item.isAnimatedImage,
      isWebpInput,
      isGifInput,
      isSingleFrame: item.frameCount === 1,
      trimEnabled: item.trimEnabled,
      trimStart: item.trimStart,
      trimEnd: item.trimEnd,
      sourceDuration: item.duration,
      fps: item.fps,
      gifColors: item.gifColors,
      gifDither: item.gifDither,
      speed: item.speed,
      cropMode: item.cropMode,
      targetSizePreset: item.targetSizePreset,
      customTargetKB: item.customTargetKB
    }

    const fmtDef = VIDEO_FORMATS.find(f => f.value === outExt)
    const mime = fmtDef?.mime || 'video/mp4'

    const runPass = async (
      passNum: number,
      override?: EncodingAttemptConfig
    ): Promise<{ blob: Blob; summary: string }> => {
      if (!activeFfmpeg) {
        throw new Error('FFmpeg engine is not initialized.')
      }
      await activeFfmpeg.deleteFile(outName).catch(() => {})
      const { args, summary } = buildFfmpegArgs(inputPath, outName, encOpts, override)
      const passLabel = override ? `Pass ${passNum}: ${override.label}...` : `Encoding ${outExt.toUpperCase()} (${summary})...`
      item.statusDetail = passLabel
      engineStatusText.value = passLabel
      item.progress = Math.min(92, Math.max(item.progress, 20 + (passNum - 1) * 14))

      const exitCode = await activeFfmpeg.exec(args)
      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with error code ${exitCode}`)
      }

      const outData = await activeFfmpeg.readFile(outName)
      const blob = new Blob([outData as unknown as BlobPart], { type: mime })
      return { blob, summary }
    }

    const targetBytes = resolveTargetBytes(item.targetSizePreset, item.customTargetKB)
    const isAudioOnly = ['mp3', 'wav', 'aac'].includes(outExt)

    let best: { blob: Blob; summary: string }
    let passesUsed = 1

    if (targetBytes === null || isAudioOnly) {
      best = await runPass(1)
    } else if (outExt === 'gif') {
      best = await runPass(1)

      if (best.blob.size > targetBytes) {
        const base = resolveBaseGifSettings(encOpts)
        const ladder = getGifOptimizationLadder(base.maxWidth, base.fps, base.colors, base.dither)
        const startIdx = pickInitialLadderIndex(best.blob.size, targetBytes, ladder.length)

        for (let i = startIdx; i < ladder.length; i++) {
          const step = ladder[i]
          if (!step) continue
          passesUsed++
          item.statusDetail = `Pass ${passesUsed}: Previous ${formatFileSize(best.blob.size)} > ${formatFileSize(targetBytes)} — trying ${step.label}...`
          const attempt = await runPass(passesUsed, step)
          if (attempt.blob.size < best.blob.size) {
            best = attempt
          }
          if (best.blob.size <= targetBytes) {
            break
          }
        }
      }
    } else if (outExt === 'webp') {
      best = await runPass(1)

      if (best.blob.size > targetBytes) {
        const base = resolveBaseWebpSettings(encOpts)
        const startW = base.maxWidth ?? (item.width || 480)
        const ladder = getWebpOptimizationLadder(startW, base.fps, base.qv)
        const startIdx = pickInitialLadderIndex(best.blob.size, targetBytes, ladder.length)

        for (let i = startIdx; i < ladder.length; i++) {
          const step = ladder[i]
          if (!step) continue
          passesUsed++
          item.statusDetail = `Pass ${passesUsed}: Previous ${formatFileSize(best.blob.size)} > ${formatFileSize(targetBytes)} — trying ${step.label}...`
          const attempt = await runPass(passesUsed, step)
          if (attempt.blob.size < best.blob.size) {
            best = attempt
          }
          if (best.blob.size <= targetBytes) {
            break
          }
        }
      }
    } else {
      // Video containers with exact target bitrate calculation + 1 correction pass if needed
      const hasTrim = item.trimEnabled && item.trimEnd > item.trimStart + 0.05
      const rawDur = hasTrim ? item.trimEnd - item.trimStart : item.duration || 5
      const effectiveDur = rawDur / (item.speed > 0 ? item.speed : 1)
      const includeAudio = !item.hasNoAudio && item.audioMode !== 'mute'
      const calc = computeVideoTargetBitrate(targetBytes, effectiveDur, includeAudio)

      best = await runPass(1, {
        label: `Target ${formatFileSize(targetBytes)} (${calc.videoBitrateKbps} kbps)`,
        videoBitrateKbps: calc.videoBitrateKbps,
        audioBitrateKbps: calc.audioBitrateKbps,
        maxWidth: calc.maxWidth
      })

      if (best.blob.size > targetBytes) {
        passesUsed = 2
        const adjustedKbps = Math.max(
          64,
          Math.floor(calc.videoBitrateKbps * (targetBytes / best.blob.size) * 0.85)
        )
        const tightenedWidth =
          adjustedKbps < 140 ? 240 : adjustedKbps < 260 ? 360 : calc.maxWidth
        const attempt = await runPass(2, {
          label: `Refining bitrate (${adjustedKbps} kbps)`,
          videoBitrateKbps: adjustedKbps,
          audioBitrateKbps: includeAudio ? Math.min(calc.audioBitrateKbps, 64) : 0,
          maxWidth: tightenedWidth
        })
        if (attempt.blob.size < best.blob.size) {
          best = attempt
        }
      }
    }

    // Clean previous URL if existing
    if (item.convertedUrl) {
      URL.revokeObjectURL(item.convertedUrl)
    }

    const url = URL.createObjectURL(best.blob)
    item.convertedBlob = best.blob
    item.convertedUrl = url
    item.convertedSize = best.blob.size
    item.status = 'done'
    item.progress = 100
    item.statusDetail = undefined

    if (targetBytes !== null && !isAudioOnly) {
      if (best.blob.size <= targetBytes) {
        item.targetSizeExceeded = false
        item.resultNote = `Fitted under ${formatFileSize(targetBytes)} (${formatFileSize(best.blob.size)} in ${passesUsed} pass${passesUsed > 1 ? 'es' : ''}) · ${best.summary}`
      } else {
        item.targetSizeExceeded = true
        item.resultNote = `Best fit: ${formatFileSize(best.blob.size)} (target ${formatFileSize(targetBytes)}) · ${best.summary} — try trimming duration or increasing speed.`
      }
    } else {
      item.resultNote = `Encoded · ${best.summary}`
    }

    engineStatusText.value = 'WebAssembly Engine Ready'
    showToast(
      `Converted: ${item.name} ➔ ${outExt.toUpperCase()} (${formatFileSize(best.blob.size)})`,
      item.targetSizeExceeded ? 'info' : 'success'
    )
  } catch (err: unknown) {
    item.status = 'error'
    item.statusDetail = undefined
    const errorMsg = err instanceof Error ? err.message : String(err)
    item.errorMessage = errorMsg || 'Conversion failed'
    engineStatusText.value = 'Engine Ready (Last job encountered error)'
    showToast(`Conversion failed for ${item.name}`, 'error')
    console.error('Transcode error:', err)
  } finally {
    if (activeFfmpeg) {
      for (const tempFile of tempFiles) {
        await activeFfmpeg.deleteFile(tempFile).catch(() => {})
      }
    }
  }
}

// Convert All Items Sequentially
const convertAll = async () => {
  const pending = queue.value.filter(i => i.status !== 'converting' && i.status !== 'done')
  if (pending.length === 0) {
    showToast('No pending items in queue', 'info')
    return
  }

  for (const item of pending) {
    selectedItemId.value = item.id
    await convertItem(item)
  }
}

// Download Converted File
const downloadItem = (item: VideoItem) => {
  if (!item.convertedUrl) {
    if (item.status !== 'converting') {
      convertItem(item)
    }
    return
  }

  const baseName = item.name.replace(/\.[^/.]+$/, '')
  const ext = item.targetFormat
  const fileName = `${baseName}_converted.${ext}`

  const a = document.createElement('a')
  a.href = item.convertedUrl
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)

  showToast(`Downloaded: ${fileName}`, 'success')
}

// Remove Item from Queue
const removeItem = (id: string) => {
  const idx = queue.value.findIndex(i => i.id === id)
  if (idx !== -1) {
    const item = queue.value[idx]
    if (item) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
      if (item.convertedUrl) URL.revokeObjectURL(item.convertedUrl)
    }
    queue.value.splice(idx, 1)

    if (selectedItemId.value === id) {
      selectedItemId.value = queue.value[0]?.id || null
    }
  }
}

// Clear Entire Queue
const clearQueue = () => {
  queue.value.forEach(item => {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
    if (item.convertedUrl) URL.revokeObjectURL(item.convertedUrl)
  })
  queue.value = []
  selectedItemId.value = null
  if (fileInputRef.value) fileInputRef.value.value = ''
  showToast('Queue cleared', 'info')
}

// Drag & Drop Handlers
const onContainerDragEnter = (e: DragEvent) => {
  e.preventDefault()
  dragCounter.value++
  isDragging.value = true
}

const onContainerDragOver = (e: DragEvent) => {
  e.preventDefault()
  if (e.dataTransfer) {
    e.dataTransfer.dropEffect = 'copy'
  }
  isDragging.value = true
}

const onContainerDragLeave = (e: DragEvent) => {
  e.preventDefault()
  dragCounter.value--
  if (dragCounter.value <= 0) {
    dragCounter.value = 0
    isDragging.value = false
  }
}

const onContainerDrop = (e: DragEvent) => {
  e.preventDefault()
  dragCounter.value = 0
  isDragging.value = false
  if (e.dataTransfer?.files?.length) {
    addFiles(e.dataTransfer.files)
  }
}

const onFileSelect = (e: Event) => {
  const target = e.target as HTMLInputElement
  if (target.files?.length) {
    addFiles(target.files)
  }
}

// Cleanup on unmount
onMounted(() => {
  // Pre-load check or lazy stand-by
})

onUnmounted(() => {
  queue.value.forEach(item => {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
    if (item.convertedUrl) URL.revokeObjectURL(item.convertedUrl)
  })
})
</script>

<template>
  <div 
    class="videoforge-container"
    @dragenter.prevent="onContainerDragEnter"
    @dragover.prevent="onContainerDragOver"
    @dragleave.prevent="onContainerDragLeave"
    @drop.prevent="onContainerDrop"
  >
    <!-- Hidden File Input -->
    <input 
      ref="fileInputRef" 
      type="file" 
      multiple
      accept="video/*,image/webp,image/gif,.mkv,.avi,.flv,.wmv,.m4v,.ts,.mov,.webp,.gif" 
      class="hidden-input" 
      @change="onFileSelect"
    />

    <!-- Drag Replacement & Drop Overlay -->
    <div v-if="isDragging" class="drag-overlay" @click.stop>
      <div class="drag-overlay-card">
        <span class="drag-overlay-icon">🎬</span>
        <h3>Drop Video or Animation Files Here</h3>
        <p>Supports MP4, WebM, MOV, MKV, AVI, WebP, GIF, MP3 & WAV</p>
      </div>
    </div>

    <!-- Header Console -->
    <header class="videoforge-header">
      <div class="header-left">
        <h2 class="videoforge-title">🎬 Video Studio</h2>
        <span class="videoforge-desc">
          Universal Video Transcoder, Audio Extractor, WebP & GIF Animation Studio
        </span>
      </div>

      <div class="header-actions">
        <button class="btn-action primary" @click="fileInputRef?.click()">
          <span>➕</span> Add Videos
        </button>
        <button v-if="queue.length > 0" class="btn-action" @click="convertAll">
          <span>⚡</span> Convert All ({{ queue.filter(i => i.status !== 'done').length }})
        </button>
        <button v-if="queue.length > 0" class="btn-action secondary" @click="clearQueue">
          <span>🗑️</span> Clear
        </button>
      </div>
    </header>

    <!-- Empty State / Dropzone -->
    <div 
      v-if="queue.length === 0" 
      class="dropzone-area"
      :class="{ dragging: isDragging }"
      @click="fileInputRef?.click()"
    >
      <div class="dropzone-icon">🎬</div>
      <h3 class="dropzone-title">Drop your video clips or WebP/GIF animations here, or click to browse</h3>
      <p class="dropzone-subtitle">
        Supports MP4, MOV, WebM, MKV, AVI, FLV, WMV, M4V, TS, WebP & GIF
      </p>

      <div class="format-pills-row">
        <span class="f-pill">MP4 (H.264)</span>
        <span class="f-pill">WebM (VP9)</span>
        <span class="f-pill">MOV</span>
        <span class="f-pill">MKV</span>
        <span class="f-pill">AVI</span>
        <span class="f-pill">WebP Animation</span>
        <span class="f-pill">GIF Animation</span>
        <span class="f-pill">MP3 Audio</span>
        <span class="f-pill">WAV</span>
      </div>

      <div class="dropzone-actions" @click.stop>
        <button class="btn-upload" @click="fileInputRef?.click()">
          <span>📁</span> Browse Local Videos
        </button>
      </div>

      <div class="dropzone-note">
        <span>⚡ Best performance with video clips up to 200 MB</span>
      </div>
    </div>

    <!-- Active Workspace -->
    <div v-else class="workspace-grid">
      <!-- Left Column: Video Preview, Trimming & Conversion Config -->
      <section v-if="selectedItem" class="main-panel">
        <!-- Video Player Card -->
        <div class="panel-card player-card">
          <div class="video-container">
            <img
              v-if="selectedItem.isAnimatedImage"
              :src="selectedItem.previewUrl"
              :alt="selectedItem.name"
              class="preview-image"
              @load="onImagePreviewLoad(selectedItem, $event)"
            />
            <video 
              v-else
              ref="videoPlayerRef"
              :src="selectedItem.previewUrl" 
              controls 
              class="preview-video"
              @loadedmetadata="onVideoMetadata(selectedItem, $event)"
            ></video>
          </div>

          <!-- Quick Video Stats Bar -->
          <div class="stats-bar">
            <div class="stat-item">
              <span class="s-label">SOURCE NAME</span>
              <span class="s-val" :title="selectedItem.name">{{ selectedItem.name }}</span>
            </div>
            <div class="stat-item">
              <span class="s-label">ORIGINAL SIZE</span>
              <span class="s-val">{{ formatFileSize(selectedItem.originalSize) }}</span>
            </div>
            <div v-if="selectedItem.duration" class="stat-item">
              <span class="s-label">DURATION</span>
              <span class="s-val">{{ formatTime(selectedItem.duration) }}</span>
            </div>
            <div v-if="selectedItem.width && selectedItem.height" class="stat-item">
              <span class="s-label">DIMENSIONS</span>
              <span class="s-val">{{ selectedItem.width }} × {{ selectedItem.height }}</span>
            </div>
            <div v-if="selectedItem.frameCount !== undefined" class="stat-item">
              <span class="s-label">FRAMES</span>
              <span class="s-val">{{ selectedItem.frameCount }} {{ selectedItem.frameCount === 1 ? 'frame (static)' : 'frames' }}</span>
            </div>
          </div>
        </div>

        <!-- Trimming & Time Range Card -->
        <div class="panel-card trim-card">
          <div class="card-title-row">
            <div class="title-with-toggle">
              <input 
                id="trim-toggle" 
                v-model="selectedItem.trimEnabled" 
                type="checkbox" 
                class="cyber-checkbox"
                @change="onTrimToggle(selectedItem)"
              />
              <label for="trim-toggle" class="card-title">✂️ Trim Clip Duration</label>
            </div>
            <div class="trim-quick-pills">
              <button type="button" class="quick-pill" @click="applyQuickTrim(selectedItem, 2)">First 2s</button>
              <button type="button" class="quick-pill" @click="applyQuickTrim(selectedItem, 3)">First 3s</button>
              <button type="button" class="quick-pill" @click="applyQuickTrim(selectedItem, 5)">First 5s</button>
              <button v-if="selectedItem.trimEnabled" type="button" class="quick-pill ghost" @click="applyQuickTrim(selectedItem, null)">Full</button>
            </div>
            <span v-if="selectedItem.trimEnabled" class="trim-summary-badge">
              Active Range: {{ formatTime(selectedItem.trimStart) }} ➔ {{ formatTime(selectedItem.trimEnd) }} 
              ({{ formatTime(Math.max(0, selectedItem.trimEnd - selectedItem.trimStart)) }})
            </span>
          </div>

          <div v-if="selectedItem.trimEnabled" class="trim-controls">
            <div class="trim-col">
              <div class="trim-label-row">
                <span class="trim-label">START TIME (s)</span>
                <button v-if="!selectedItem.isAnimatedImage" class="btn-time-set" @click="setTrimPoint('start')">⏱️ Set Current Player Time</button>
              </div>
              <input 
                v-model.number="selectedItem.trimStart" 
                type="number" 
                min="0" 
                step="0.1"
                :max="selectedItem.trimEnd" 
                class="time-input" 
              />
            </div>

            <div class="trim-col">
              <div class="trim-label-row">
                <span class="trim-label">END TIME (s)</span>
                <button v-if="!selectedItem.isAnimatedImage" class="btn-time-set" @click="setTrimPoint('end')">⏱️ Set Current Player Time</button>
              </div>
              <input 
                v-model.number="selectedItem.trimEnd" 
                type="number" 
                step="0.1"
                :min="selectedItem.trimStart" 
                :max="selectedItem.duration || 9999" 
                class="time-input" 
              />
            </div>
          </div>
        </div>

        <!-- Conversion Settings Card -->
        <div class="panel-card config-card">
          <div class="card-title-row">
            <span class="card-title">⚙️ Output Settings & Target Format</span>
          </div>

          <!-- One-Click Size & Discord Presets -->
          <div class="setting-group">
            <label class="setting-label">QUICK SIZE & DISCORD PRESETS:</label>
            <div class="quick-presets-row">
              <button type="button" class="preset-chip" @click="applyQuickPreset(selectedItem, 'discord-gif-512')">
                👾 Discord GIF ≤ 512 KB
              </button>
              <button type="button" class="preset-chip" @click="applyQuickPreset(selectedItem, 'discord-emoji-256')">
                😀 Discord Emoji ≤ 256 KB
              </button>
              <button type="button" class="preset-chip" @click="applyQuickPreset(selectedItem, 'compact-webp-512')">
                🖼️ Compact WebP ≤ 512 KB
              </button>
              <button type="button" class="preset-chip" @click="applyQuickPreset(selectedItem, 'discord-video-10mb')">
                🎬 Discord Video ≤ 10 MB
              </button>
            </div>
          </div>

          <!-- Format Picker -->
          <div class="setting-group">
            <label class="setting-label">TARGET FORMAT:</label>
            <div class="format-grid">
              <button 
                v-for="fmt in VIDEO_FORMATS" 
                :key="fmt.value"
                class="format-btn"
                :class="{ active: selectedItem.targetFormat === fmt.value }"
                :disabled="fmt.category === 'audio' && selectedItem.hasNoAudio"
                :title="fmt.category === 'audio' && selectedItem.hasNoAudio ? 'Source file has no audio track' : fmt.desc"
                @click="selectTargetFormat(selectedItem, fmt)"
              >
                <span class="fmt-icon">{{ fmt.icon }}</span>
                <div class="fmt-text">
                  <span class="fmt-label">{{ fmt.label }}</span>
                  <span class="fmt-desc">{{ fmt.desc }}</span>
                </div>
              </button>
            </div>
          </div>

          <!-- Primary Settings Row (Quality, Scale, Target Size, Audio) -->
          <div class="settings-two-col">
            <!-- Quality Preset -->
            <div class="setting-col">
              <label class="setting-label">QUALITY & ENCODING PRESET:</label>
              <select v-model="selectedItem.quality" class="cyber-select">
                <option value="balanced">Balanced (Optimal Quality / File Size)</option>
                <option value="high">High Fidelity (Visually Lossless, larger file)</option>
                <option value="small">Small File / Discord (Compact FPS, palette & bitrate)</option>
                <option
                  value="remux"
                  :disabled="!canUseRemux(selectedItem)"
                >
                  Lightning Remux (Stream copy, instant finish)
                </option>
              </select>
            </div>

            <!-- Resolution Scale -->
            <div class="setting-col">
              <label class="setting-label">RESOLUTION SCALE:</label>
              <select v-model="selectedItem.resolution" class="cyber-select">
                <option value="original">Original Resolution (100%)</option>
                <option value="1080p">1080p (Full HD - max 1920px)</option>
                <option value="720p">720p (HD - max 1280px)</option>
                <option value="480p">480p (SD - max 854px / GIF 480px)</option>
                <option value="360p">360p (Mobile - max 640px / GIF 360px)</option>
                <option value="320px">320px (Discord Sticker / Compact GIF)</option>
                <option value="240px">240px (Ultra Compact GIF)</option>
                <option value="160px">160px (Avatar / Mini GIF)</option>
                <option value="128px">128px (Discord Emoji)</option>
              </select>
            </div>

            <!-- Target File Size Auto-Fit -->
            <div v-if="!['mp3', 'wav', 'aac'].includes(selectedItem.targetFormat)" class="setting-col">
              <label class="setting-label">🎯 TARGET MAX FILE SIZE (AUTO-FIT):</label>
              <div class="target-size-row">
                <select v-model="selectedItem.targetSizePreset" class="cyber-select flex-1">
                  <option value="none">No Size Limit (Single Pass)</option>
                  <option value="256kb">≤ 256 KB (Discord Emoji)</option>
                  <option value="512kb">≤ 512 KB (Discord Sticker / GIF)</option>
                  <option value="1mb">≤ 1 MB (Chat / Forum GIF)</option>
                  <option value="2mb">≤ 2 MB (Social Media GIF)</option>
                  <option value="8mb">≤ 8 MB (Discord Classic)</option>
                  <option value="10mb">≤ 10 MB (Discord Standard)</option>
                  <option value="custom">Custom Limit (KB)</option>
                </select>
                <input
                  v-if="selectedItem.targetSizePreset === 'custom'"
                  v-model.number="selectedItem.customTargetKB"
                  type="number"
                  min="32"
                  max="204800"
                  step="32"
                  class="time-input custom-kb-input"
                  aria-label="Custom target size in KB"
                />
              </div>
            </div>

            <!-- Audio Mode -->
            <div v-if="!selectedItem.hasNoAudio && !['mp3', 'wav', 'aac', 'gif', 'webp'].includes(selectedItem.targetFormat)" class="setting-col">
              <label class="setting-label">AUDIO TRACK HANDLING:</label>
              <select v-model="selectedItem.audioMode" class="cyber-select">
                <option value="keep">Keep Audio Track (Default)</option>
                <option value="mute">Mute / Strip Audio (Video Only)</option>
              </select>
            </div>
          </div>

          <!-- Compression & Size Optimization Controls -->
          <div class="optimization-panel">
            <span class="setting-label">COMPRESSION & SIZE TUNING (FPS · SPEED · CROP{{ selectedItem.targetFormat === 'gif' ? ' · GIF PALETTE' : '' }}):</span>
            <div class="settings-two-col">
              <div v-if="!['mp3', 'wav', 'aac'].includes(selectedItem.targetFormat)" class="setting-col">
                <label class="setting-label">FRAME RATE (FPS):</label>
                <select v-model.number="selectedItem.fps" class="cyber-select">
                  <option :value="0">Auto (Use Preset)</option>
                  <option :value="20">20 fps (Smooth)</option>
                  <option :value="15">15 fps (High GIF/WebP)</option>
                  <option :value="12">12 fps (Standard GIF)</option>
                  <option :value="10">10 fps (Compact)</option>
                  <option :value="8">8 fps (Discord Friendly)</option>
                  <option :value="6">6 fps (Ultra Light)</option>
                  <option :value="5">5 fps (Minimum)</option>
                </select>
              </div>

              <div class="setting-col">
                <label class="setting-label">PLAYBACK SPEED:</label>
                <select v-model.number="selectedItem.speed" class="cyber-select">
                  <option :value="0.75">0.75× (Slow Motion)</option>
                  <option :value="1">1× (Normal Speed)</option>
                  <option :value="1.25">1.25× (Faster · -20% frames)</option>
                  <option :value="1.5">1.5× (Fast · -33% frames)</option>
                  <option :value="2">2× (Double · -50% frames)</option>
                </select>
              </div>

              <div v-if="!['mp3', 'wav', 'aac'].includes(selectedItem.targetFormat)" class="setting-col">
                <label class="setting-label">SPATIAL CROP:</label>
                <select v-model="selectedItem.cropMode" class="cyber-select">
                  <option value="none">No Crop (Original Aspect)</option>
                  <option value="square">1:1 Square (Center — Emoji/Avatar)</option>
                  <option value="16:9">16:9 Widescreen (Center)</option>
                  <option value="9:16">9:16 Vertical (Center)</option>
                </select>
              </div>

              <div v-if="selectedItem.targetFormat === 'gif'" class="setting-col">
                <label class="setting-label">GIF COLOR PALETTE:</label>
                <select v-model.number="selectedItem.gifColors" class="cyber-select">
                  <option :value="0">Auto (Use Preset)</option>
                  <option :value="256">256 Colors (Max Detail)</option>
                  <option :value="128">128 Colors (Balanced)</option>
                  <option :value="64">64 Colors (Discord Compact)</option>
                  <option :value="48">48 Colors (Light)</option>
                  <option :value="32">32 Colors (Very Light)</option>
                  <option :value="16">16 Colors (Minimal)</option>
                </select>
              </div>

              <div v-if="selectedItem.targetFormat === 'gif'" class="setting-col">
                <label class="setting-label">GIF DITHERING:</label>
                <select v-model="selectedItem.gifDither" class="cyber-select">
                  <option value="bayer_low">Balanced Bayer (Compact & Crisp)</option>
                  <option value="none">None (Smallest Size · Ideal UI/Anime)</option>
                  <option value="bayer">Sharp Bayer (Richer Gradients)</option>
                  <option value="sierra2_4a">Smooth Sierra (Best Gradients, Larger)</option>
                </select>
              </div>
            </div>
          </div>

          <!-- Action & Progress Bar -->
          <div class="action-footer">
            <div v-if="selectedItem.status === 'error' && selectedItem.errorMessage" class="error-banner">
              <span>❌</span>
              <span>{{ selectedItem.errorMessage }}</span>
            </div>

            <div
              v-if="selectedItem.status === 'done' && selectedItem.resultNote"
              class="result-note-banner"
              :class="{ warning: selectedItem.targetSizeExceeded }"
            >
              <span>{{ selectedItem.targetSizeExceeded ? '⚠️' : '✅' }}</span>
              <span>{{ selectedItem.resultNote }}</span>
            </div>

            <div v-if="selectedItem.status === 'converting'" class="progress-container">
              <div class="progress-bar-track">
                <div class="progress-bar-fill" :style="{ width: `${selectedItem.progress}%` }"></div>
              </div>
              <div class="progress-label-row">
                <span>{{ selectedItem.statusDetail || 'Transcoding with WebAssembly...' }}</span>
                <span class="pct">{{ selectedItem.progress }}%</span>
              </div>
            </div>

            <div class="action-buttons-row">
              <button 
                v-if="selectedItem.status === 'done'" 
                class="btn-primary-action download"
                @click="downloadItem(selectedItem)"
              >
                <span>💾</span> Download {{ selectedItem.targetFormat.toUpperCase() }} ({{ formatFileSize(selectedItem.convertedSize) }})
              </button>

              <button 
                v-else
                class="btn-primary-action convert"
                :disabled="selectedItem.status === 'converting'"
                @click="convertItem(selectedItem)"
              >
                <span v-if="selectedItem.status === 'converting'">⏳ Converting...</span>
                <span v-else>⚡ Convert {{ selectedItem.originalExt.toUpperCase() }} ➔ {{ selectedItem.targetFormat.toUpperCase() }}</span>
              </button>

              <button 
                v-if="selectedItem.status === 'done'"
                class="btn-secondary-action"
                @click="convertItem(selectedItem)"
              >
                <span>🔄</span> Re-encode
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- Right Column: Queue & Batch Actions -->
      <aside class="queue-panel">
        <div class="queue-card">
          <div class="queue-header">
            <span class="queue-title">Batch Queue ({{ queue.length }})</span>
            <button class="btn-text-action" @click="fileInputRef?.click()">+ Add More</button>
          </div>

          <div class="queue-items-list">
            <div 
              v-for="item in queue" 
              :key="item.id"
              class="queue-item"
              :class="{ 
                active: selectedItem?.id === item.id,
                done: item.status === 'done',
                converting: item.status === 'converting',
                error: item.status === 'error'
              }"
              @click="selectedItemId = item.id"
            >
              <div class="item-left">
                <span class="item-status-icon">
                  <span v-if="item.status === 'done'">✅</span>
                  <span v-else-if="item.status === 'converting'">⏳</span>
                  <span v-else-if="item.status === 'error'">❌</span>
                  <span v-else>🎬</span>
                </span>
                <div class="item-meta">
                  <span class="item-name" :title="item.name">{{ item.name }}</span>
                  <div class="item-sub">
                    <span>{{ formatFileSize(item.originalSize) }}</span>
                    <span>➔</span>
                    <span class="target-tag">{{ item.targetFormat.toUpperCase() }}</span>
                    <span v-if="item.status === 'done'" class="result-size">
                      ({{ formatFileSize(item.convertedSize) }})
                    </span>
                  </div>
                </div>
              </div>

              <div class="item-actions" @click.stop>
                <button 
                  v-if="item.status === 'done'" 
                  class="btn-mini-download" 
                  title="Download"
                  @click="downloadItem(item)"
                >
                  💾
                </button>
                <button 
                  class="btn-mini-remove" 
                  title="Remove from queue"
                  @click="removeItem(item.id)"
                >
                  ✕
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Terminal Logs Drawer (Collapsible) -->
        <div class="logs-card">
          <div class="logs-header" @click="showLogs = !showLogs">
            <span class="logs-title">🖥️ FFmpeg Terminal Output</span>
            <span class="logs-toggle">{{ showLogs ? '▲ Hide' : '▼ View Logs' }}</span>
          </div>
          <div v-if="showLogs" class="logs-terminal">
            <pre v-if="terminalLogs.length > 0"><code>{{ terminalLogs.join('\n') }}</code></pre>
            <p v-else class="logs-empty">No FFmpeg terminal events recorded yet.</p>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.videoforge-container {
  display: flex;
  flex-direction: column;
  gap: 16px;
  max-width: 1200px;
  margin: 0 auto;
  padding-bottom: 24px;
  position: relative;
  min-height: 520px;
}

/* Drag Overlay */
.drag-overlay {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(10, 14, 23, 0.9);
  backdrop-filter: blur(8px);
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed #ff1e42;
  border-radius: 12px;
  pointer-events: none;
}

.drag-overlay-card {
  text-align: center;
  background: #0f1420;
  border: 1px solid rgba(255, 30, 66, 0.4);
  padding: 32px 48px;
  border-radius: 12px;
  box-shadow: 0 10px 40px rgba(255, 30, 66, 0.2);
}

.drag-overlay-icon {
  font-size: 3rem;
  display: block;
  margin-bottom: 8px;
}

.drag-overlay-card h3 {
  margin: 0 0 4px;
  font-size: 1.3rem;
  color: #f8fafc;
}

.drag-overlay-card p {
  margin: 0;
  font-size: 0.85rem;
  color: #94a3b8;
}

/* Header */
.videoforge-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
  padding: 16px 20px;
  background: #0f1420;
  border: 1px solid #1c2638;
  border-radius: 10px;
}

.header-left {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.videoforge-title {
  margin: 0;
  font-size: 1.3rem;
  font-weight: 800;
  color: #f8fafc;
}

.videoforge-desc {
  font-size: 0.8rem;
  color: #94a3b8;
}

.header-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.btn-action {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-radius: 6px;
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  background: #141b2b;
  border: 1px solid #23304a;
  color: #cbd5e1;
  transition: all 0.2s;
}

.btn-action:hover {
  border-color: #ff1e42;
  color: #ffffff;
}

.btn-action.primary {
  background: #ff1e42;
  border-color: #ff1e42;
  color: #ffffff;
}

.btn-action.primary:hover {
  background: #e01638;
}

.btn-action.secondary:hover {
  border-color: #ef4444;
  color: #ef4444;
}

/* Dropzone */
.dropzone-area {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 64px 24px;
  background: #0c1017;
  border: 2px dashed #23304a;
  border-radius: 12px;
  text-align: center;
  cursor: pointer;
  transition: all 0.2s;
}

.dropzone-area:hover, .dropzone-area.dragging {
  border-color: #ff1e42;
  background: rgba(255, 30, 66, 0.04);
}

.hidden-input {
  display: none;
}

.dropzone-icon {
  font-size: 3.5rem;
  margin-bottom: 12px;
}

.dropzone-title {
  margin: 0 0 6px;
  font-size: 1.25rem;
  font-weight: 700;
  color: #f8fafc;
}

.dropzone-subtitle {
  margin: 0 0 20px;
  font-size: 0.85rem;
  color: #64748b;
  max-width: 580px;
  line-height: 1.4;
}

.format-pills-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  justify-content: center;
  margin-bottom: 24px;
  max-width: 600px;
}

.f-pill {
  font-size: 0.72rem;
  font-weight: 700;
  padding: 3px 8px;
  background: #141b2b;
  border: 1px solid #1c2638;
  border-radius: 4px;
  color: #cbd5e1;
}

.dropzone-actions {
  margin-bottom: 16px;
}

.btn-upload {
  padding: 10px 20px;
  border-radius: 6px;
  font-size: 0.88rem;
  font-weight: 700;
  cursor: pointer;
  background: #ff1e42;
  border: none;
  color: #ffffff;
  transition: all 0.2s;
}

.btn-upload:hover {
  background: #e01638;
}

.dropzone-note {
  font-size: 0.75rem;
  color: #64748b;
}

/* Workspace Grid */
.workspace-grid {
  display: grid;
  grid-template-columns: 1fr 340px;
  gap: 16px;
  align-items: start;
}

@media (max-width: 960px) {
  .workspace-grid {
    grid-template-columns: 1fr;
  }
}

.main-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.panel-card {
  background: #0f1420;
  border: 1px solid #1c2638;
  border-radius: 10px;
  overflow: hidden;
}

/* Player Card */
.player-card {
  display: flex;
  flex-direction: column;
}

.video-container {
  width: 100%;
  max-height: 420px;
  background: #000000;
  display: flex;
  align-items: center;
  justify-content: center;
}

.preview-video {
  width: 100%;
  max-height: 420px;
  outline: none;
}

.preview-image {
  max-width: 100%;
  max-height: 420px;
  object-fit: contain;
  display: block;
}

.stats-bar {
  display: flex;
  gap: 16px;
  padding: 12px 16px;
  background: #141b2b;
  border-top: 1px solid #1c2638;
  flex-wrap: wrap;
}

.stat-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.s-label {
  font-size: 0.62rem;
  font-weight: 700;
  color: #64748b;
  letter-spacing: 0.05em;
}

.s-val {
  font-size: 0.8rem;
  font-weight: 600;
  color: #cbd5e1;
}

/* Trim Card */
.trim-card {
  padding: 16px;
}

.card-title-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}

.title-with-toggle {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cyber-checkbox {
  width: 16px;
  height: 16px;
  accent-color: #ff1e42;
  cursor: pointer;
}

.card-title {
  font-size: 0.92rem;
  font-weight: 700;
  color: #f8fafc;
  cursor: pointer;
}

.trim-summary-badge {
  font-size: 0.72rem;
  font-weight: 700;
  color: #ff4d6d;
  background: rgba(255, 30, 66, 0.12);
  border: 1px solid rgba(255, 30, 66, 0.35);
  padding: 2px 8px;
  border-radius: 4px;
}

.trim-controls {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
  padding-top: 8px;
  border-top: 1px solid #1c2638;
}

@media (max-width: 600px) {
  .trim-controls {
    grid-template-columns: 1fr;
  }
}

.trim-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.trim-label-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.trim-label {
  font-size: 0.65rem;
  font-weight: 700;
  color: #94a3b8;
}

.btn-time-set {
  background: transparent;
  border: none;
  color: #00f0ff;
  font-size: 0.68rem;
  font-weight: 700;
  cursor: pointer;
  padding: 0;
}

.btn-time-set:hover {
  text-decoration: underline;
}

.time-input {
  background: #141b2b;
  border: 1px solid #1c2638;
  border-radius: 6px;
  color: #f8fafc;
  padding: 8px 12px;
  font-size: 0.85rem;
  outline: none;
}

.time-input:focus {
  border-color: #ff1e42;
}

/* Config Card */
.config-card {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.setting-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.setting-label {
  font-size: 0.68rem;
  font-weight: 700;
  color: #64748b;
  letter-spacing: 0.05em;
}

.format-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 8px;
}

.format-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  background: #141b2b;
  border: 1px solid #1c2638;
  border-radius: 6px;
  cursor: pointer;
  text-align: left;
  transition: all 0.2s;
}

.format-btn:hover {
  border-color: #ff1e42;
  background: rgba(255, 30, 66, 0.04);
}

.format-btn.active {
  border-color: #ff1e42;
  background: rgba(255, 30, 66, 0.12);
  box-shadow: 0 0 12px rgba(255, 30, 66, 0.15);
}

.format-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.format-btn:disabled:hover {
  border-color: #1c2638;
  background: #141b2b;
}

.fmt-icon {
  font-size: 1.4rem;
}

.fmt-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.fmt-label {
  font-size: 0.8rem;
  font-weight: 700;
  color: #f8fafc;
}

.fmt-desc {
  font-size: 0.65rem;
  color: #94a3b8;
  line-height: 1.2;
}

.settings-two-col {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
}

.setting-col {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.cyber-select {
  background: #141b2b;
  border: 1px solid #1c2638;
  border-radius: 6px;
  color: #f8fafc;
  padding: 8px 12px;
  font-size: 0.8rem;
  outline: none;
  cursor: pointer;
}

.cyber-select:focus {
  border-color: #ff1e42;
}

/* Action Footer */
.action-footer {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 12px;
  border-top: 1px solid #1c2638;
}

.error-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 6px;
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.45);
  color: #fca5a5;
  font-size: 0.78rem;
  line-height: 1.4;
}

.result-note-banner {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 6px;
  background: rgba(16, 185, 129, 0.12);
  border: 1px solid rgba(16, 185, 129, 0.4);
  color: #6ee7b7;
  font-size: 0.76rem;
  line-height: 1.4;
}

.result-note-banner.warning {
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(245, 158, 11, 0.45);
  color: #fcd34d;
}

.trim-quick-pills,
.quick-presets-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.quick-pill {
  background: #141b2b;
  border: 1px solid #23304a;
  color: #cbd5e1;
  border-radius: 5px;
  padding: 3px 8px;
  font-size: 0.68rem;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.15s;
}

.quick-pill:hover {
  border-color: #ff1e42;
  color: #ffffff;
}

.quick-pill.ghost {
  border-color: #334155;
  color: #94a3b8;
}

.preset-chip {
  background: rgba(255, 30, 66, 0.08);
  border: 1px solid rgba(255, 30, 66, 0.32);
  color: #f8fafc;
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 0.74rem;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.15s;
}

.preset-chip:hover {
  background: rgba(255, 30, 66, 0.2);
  border-color: #ff1e42;
}

.target-size-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.flex-1 {
  flex: 1;
  min-width: 0;
}

.custom-kb-input {
  width: 96px;
  flex-shrink: 0;
}

.optimization-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  background: #0c1017;
  border: 1px solid #1c2638;
  border-radius: 8px;
}

.progress-container {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.progress-bar-track {
  width: 100%;
  height: 8px;
  background: #141b2b;
  border-radius: 4px;
  overflow: hidden;
}

.progress-bar-fill {
  height: 100%;
  background: linear-gradient(90deg, #ff1e42, #00f0ff);
  transition: width 0.2s ease;
}

.progress-label-row {
  display: flex;
  justify-content: space-between;
  font-size: 0.72rem;
  color: #94a3b8;
}

.progress-label-row .pct {
  color: #00f0ff;
  font-weight: 700;
}

.action-buttons-row {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.btn-primary-action {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 12px 20px;
  border-radius: 6px;
  font-size: 0.9rem;
  font-weight: 700;
  cursor: pointer;
  border: none;
  transition: all 0.2s;
}

.btn-primary-action.convert {
  background: #ff1e42;
  color: #ffffff;
}

.btn-primary-action.convert:hover:not(:disabled) {
  background: #e01638;
}

.btn-primary-action.convert:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.btn-primary-action.download {
  background: #10b981;
  color: #ffffff;
}

.btn-primary-action.download:hover {
  background: #059669;
}

.btn-secondary-action {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 12px 16px;
  border-radius: 6px;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  background: #141b2b;
  border: 1px solid #1c2638;
  color: #cbd5e1;
}

.btn-secondary-action:hover {
  border-color: #ff1e42;
  color: #ffffff;
}

/* Queue Panel */
.queue-panel {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.queue-card {
  background: #0f1420;
  border: 1px solid #1c2638;
  border-radius: 10px;
  overflow: hidden;
}

.queue-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 16px;
  background: #141b2b;
  border-bottom: 1px solid #1c2638;
}

.queue-title {
  font-size: 0.82rem;
  font-weight: 700;
  color: #f8fafc;
}

.btn-text-action {
  background: transparent;
  border: none;
  color: #ff4d6d;
  font-size: 0.75rem;
  font-weight: 700;
  cursor: pointer;
}

.btn-text-action:hover {
  text-decoration: underline;
}

.queue-items-list {
  display: flex;
  flex-direction: column;
  max-height: 480px;
  overflow-y: auto;
}

.queue-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
  border-bottom: 1px solid #1c2638;
  cursor: pointer;
  transition: all 0.15s;
}

.queue-item:hover {
  background: rgba(255, 30, 66, 0.03);
}

.queue-item.active {
  background: rgba(255, 30, 66, 0.08);
  border-left: 3px solid #ff1e42;
}

.item-left {
  display: flex;
  align-items: center;
  gap: 10px;
  overflow: hidden;
}

.item-status-icon {
  font-size: 1.1rem;
  flex-shrink: 0;
}

.item-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overflow: hidden;
}

.item-name {
  font-size: 0.78rem;
  font-weight: 600;
  color: #f8fafc;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.item-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 0.68rem;
  color: #64748b;
}

.target-tag {
  color: #00f0ff;
  font-weight: 700;
}

.result-size {
  color: #10b981;
  font-weight: 600;
}

.item-actions {
  display: flex;
  gap: 4px;
}

.btn-mini-download, .btn-mini-remove {
  background: #141b2b;
  border: 1px solid #23304a;
  border-radius: 4px;
  color: #cbd5e1;
  font-size: 0.72rem;
  padding: 3px 6px;
  cursor: pointer;
}

.btn-mini-download:hover {
  border-color: #10b981;
  color: #10b981;
}

.btn-mini-remove:hover {
  border-color: #ef4444;
  color: #ef4444;
}

/* Logs Drawer */
.logs-card {
  background: #0f1420;
  border: 1px solid #1c2638;
  border-radius: 10px;
  overflow: hidden;
}

.logs-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
  background: #141b2b;
  cursor: pointer;
}

.logs-title {
  font-size: 0.75rem;
  font-weight: 700;
  color: #cbd5e1;
}

.logs-toggle {
  font-size: 0.7rem;
  color: #64748b;
}

.logs-terminal {
  max-height: 200px;
  overflow-y: auto;
  background: #080c14;
  padding: 10px;
  font-family: monospace;
}

.logs-terminal pre {
  margin: 0;
  font-size: 0.68rem;
  color: #00f0ff;
  white-space: pre-wrap;
  word-break: break-all;
}

.logs-empty {
  margin: 0;
  font-size: 0.7rem;
  color: #64748b;
  text-align: center;
  padding: 12px;
}
</style>
