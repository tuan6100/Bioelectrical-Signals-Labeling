let audioCtx = null
let currentAudioSource = null
let cachedSignalAudio = null

export const PLAYBACK_SPEED_OPTIONS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2]
export const DEFAULT_PLAYBACK_SPEED = 0.5

function sanitizePlaybackRate(rate) {
    const num = Number(rate)
    if (!Number.isFinite(num) || num <= 0) return DEFAULT_PLAYBACK_SPEED
    return Math.max(0.05, Math.min(4, num))
}

function getOrCreateAudioContext() {
    const AudioContext = window.AudioContext || window.webkitAudioContext
    if (!AudioContext) return null
    // One shared context: browsers cap how many can be open at once.
    if (!audioCtx) audioCtx = new AudioContext()
    if (audioCtx.state === 'suspended') audioCtx.resume()
    return audioCtx
}

function buildAudioBuffer(ctx, samplesChunk, samplingRateHz) {
    const chunkLen = samplesChunk.length
    if (chunkLen < 2) return null
    const startTimeMs = samplesChunk[0].time
    const endTimeMs = samplesChunk[chunkLen - 1].time
    const realDurationSec = (endTimeMs - startTimeMs) / 1000
    if (realDurationSec <= 0) return null

    const safeSampleRate = Number.isFinite(samplingRateHz) && samplingRateHz >= 3000
        ? Math.min(samplingRateHz, 768000)
        : (ctx.sampleRate || 44100)

    const requiredFrames = Math.floor(realDurationSec * safeSampleRate)
    if (requiredFrames < 2) return null

    const audioBuffer = ctx.createBuffer(1, requiredFrames, safeSampleRate)
    const channelData = audioBuffer.getChannelData(0)
    let maxVal = 0
    for (let i = 0; i < chunkLen; i++) {
        const absVal = Math.abs(samplesChunk[i].value)
        if (absVal > maxVal) maxVal = absVal
    }
    if (maxVal < 10) maxVal = 10

    for (let i = 0; i < requiredFrames; i++) {
        const progress = i / (requiredFrames - 1)
        const originalIndexFloat = progress * (chunkLen - 1)
        const idx1 = Math.floor(originalIndexFloat)
        const idx2 = Math.ceil(originalIndexFloat)
        const fraction = originalIndexFloat - idx1
        const val1 = samplesChunk[idx1].value
        const val2 = samplesChunk[idx2].value
        const interpolatedValue = val1 + (val2 - val1) * fraction
        const valNormalized = (interpolatedValue / maxVal) * 1.5
        channelData[i] = Math.max(-1, Math.min(1, valNormalized))
    }

    return { buffer: audioBuffer, startTimeMs, endTimeMs, sampleRate: safeSampleRate }
}

function startBufferSource(ctx, audioBuffer, offsetSec, playbackRate) {
    stopSound()
    const safeOffset = Math.max(0, offsetSec)
    if (safeOffset >= audioBuffer.duration) return null

    const safeRate = sanitizePlaybackRate(playbackRate)
    const source = ctx.createBufferSource()
    source.buffer = audioBuffer
    source.playbackRate.value = safeRate
    source.connect(ctx.destination)
    source.start(0, safeOffset)
    source.isPlaying = true
    currentAudioSource = source
    source.onended = () => {
        source.isPlaying = false
        if (currentAudioSource === source) currentAudioSource = null
    }
    return { ctx, source, playbackRate: safeRate }
}

export function setPlaybackRate(rate) {
    if (!currentAudioSource) return
    const safeRate = sanitizePlaybackRate(rate)
    if (audioCtx) {
        currentAudioSource.playbackRate.setValueAtTime(safeRate, audioCtx.currentTime)
    } else {
        currentAudioSource.playbackRate.value = safeRate
    }
}

export function stopSound() {
    if (!currentAudioSource) return
    const src = currentAudioSource
    currentAudioSource = null
    src.isPlaying = false
    try {
        src.stop()
    } catch (_) {}
    try {
        src.disconnect()
    } catch (_) {}
}

/**
 * Plays the full signal starting from `fromMs`, caching the AudioBuffer for instant seeking.
 * @param {Array<{time: number, value: number}>} samples
 * @param {number} samplingRateHz
 * @param {number} fromMs
 * @param {number} [playbackRate=DEFAULT_PLAYBACK_SPEED]
 * @returns { ctx, source, playbackRate } or undefined.
 */
export function playSignalFrom(samples, samplingRateHz, fromMs, playbackRate = DEFAULT_PLAYBACK_SPEED) {
    const ctx = getOrCreateAudioContext()
    if (!ctx || !samples || samples.length < 2) return

    const safeSampleRate = Number.isFinite(samplingRateHz) && samplingRateHz >= 3000
        ? Math.min(samplingRateHz, 768000)
        : (ctx.sampleRate || 44100)

    if (
        !cachedSignalAudio ||
        cachedSignalAudio.samples !== samples ||
        cachedSignalAudio.sampleRate !== safeSampleRate
    ) {
        const built = buildAudioBuffer(ctx, samples, safeSampleRate)
        if (!built) return
        cachedSignalAudio = { samples, ...built }
    }

    const offsetSec = Math.max(0, (fromMs - cachedSignalAudio.startTimeMs) / 1000)
    return startBufferSource(ctx, cachedSignalAudio.buffer, offsetSec, playbackRate) ?? undefined
}

/**
 * Plays the chunk once at the requested playback speed.
 * @param {Array<{time: number, value: number}>} samplesChunk
 * @param {number} samplingRateHz
 * @param {number} [playbackRate=DEFAULT_PLAYBACK_SPEED]
 * @returns { ctx, source, playbackRate } so callers can follow playback time, or undefined.
 */
export function makeSound(samplesChunk, samplingRateHz, playbackRate = DEFAULT_PLAYBACK_SPEED) {
    const ctx = getOrCreateAudioContext()
    if (!ctx || !samplesChunk || samplesChunk.length < 2) return
    const built = buildAudioBuffer(ctx, samplesChunk, samplingRateHz)
    if (!built) return
    return startBufferSource(ctx, built.buffer, 0, playbackRate) ?? undefined
}
