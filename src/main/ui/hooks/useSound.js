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

function isFlatSeries(samples) {
    return Boolean(samples && samples.times && samples.values)
}

function getSeriesLength(samples) {
    if (!samples) return 0
    if (isFlatSeries(samples)) {
        return samples.length ?? Math.min(samples.times.length, samples.values.length)
    }
    return Array.isArray(samples) ? samples.length : 0
}

function buildAudioBuffer(ctx, samplesChunk, samplingRateHz) {
    const chunkLen = getSeriesLength(samplesChunk)
    if (chunkLen < 2) return null

    const flat = isFlatSeries(samplesChunk)
    const times = flat ? samplesChunk.times : null
    const values = flat ? samplesChunk.values : null

    const startTimeMs = flat ? times[0] : samplesChunk[0].time
    const endTimeMs = flat ? times[chunkLen - 1] : samplesChunk[chunkLen - 1].time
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
    if (flat) {
        for (let i = 0; i < chunkLen; i++) {
            const absVal = Math.abs(values[i])
            if (absVal > maxVal) maxVal = absVal
        }
    } else {
        for (let i = 0; i < chunkLen; i++) {
            const absVal = Math.abs(samplesChunk[i].value)
            if (absVal > maxVal) maxVal = absVal
        }
    }
    if (maxVal < 10) maxVal = 10

    const invScale = 1.5 / maxVal
    const ratio = (chunkLen - 1) / (requiredFrames - 1)
    if (flat) {
        for (let i = 0; i < requiredFrames; i++) {
            const originalIndexFloat = i * ratio
            const idx1 = Math.floor(originalIndexFloat)
            const idx2 = Math.min(chunkLen - 1, idx1 + 1)
            const fraction = originalIndexFloat - idx1
            const val1 = values[idx1]
            const interpolatedValue = val1 + (values[idx2] - val1) * fraction
            const valNormalized = interpolatedValue * invScale
            channelData[i] = valNormalized > 1 ? 1 : (valNormalized < -1 ? -1 : valNormalized)
        }
    } else {
        for (let i = 0; i < requiredFrames; i++) {
            const originalIndexFloat = i * ratio
            const idx1 = Math.floor(originalIndexFloat)
            const idx2 = Math.min(chunkLen - 1, idx1 + 1)
            const fraction = originalIndexFloat - idx1
            const val1 = samplesChunk[idx1].value
            const interpolatedValue = val1 + (samplesChunk[idx2].value - val1) * fraction
            const valNormalized = interpolatedValue * invScale
            channelData[i] = valNormalized > 1 ? 1 : (valNormalized < -1 ? -1 : valNormalized)
        }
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
 * @param {{times: Float64Array, values: Float64Array, length?: number}|Array<{time: number, value: number}>} samples
 * @param {number} samplingRateHz
 * @param {number} fromMs
 * @param {number} [playbackRate=DEFAULT_PLAYBACK_SPEED]
 * @returns { ctx, source, playbackRate } or undefined.
 */
export function playSignalFrom(samples, samplingRateHz, fromMs, playbackRate = DEFAULT_PLAYBACK_SPEED) {
    const ctx = getOrCreateAudioContext()
    if (!ctx || getSeriesLength(samples) < 2) return

    const safeSampleRate = Number.isFinite(samplingRateHz) && samplingRateHz >= 3000
        ? Math.min(samplingRateHz, 768000)
        : (ctx.sampleRate || 44100)

    const cacheKey = isFlatSeries(samples) ? samples.values : samples
    if (
        !cachedSignalAudio ||
        cachedSignalAudio.cacheKey !== cacheKey ||
        cachedSignalAudio.sampleRate !== safeSampleRate
    ) {
        const built = buildAudioBuffer(ctx, samples, safeSampleRate)
        if (!built) return
        cachedSignalAudio = { cacheKey, ...built }
    }

    const offsetSec = Math.max(0, (fromMs - cachedSignalAudio.startTimeMs) / 1000)
    return startBufferSource(ctx, cachedSignalAudio.buffer, offsetSec, playbackRate) ?? undefined
}

/**
 * Plays the chunk once at the requested playback speed.
 * @param {{times: Float64Array, values: Float64Array, length?: number}|Array<{time: number, value: number}>} samplesChunk
 * @param {number} samplingRateHz
 * @param {number} [playbackRate=DEFAULT_PLAYBACK_SPEED]
 * @returns { ctx, source, playbackRate } so callers can follow playback time, or undefined.
 */
export function makeSound(samplesChunk, samplingRateHz, playbackRate = DEFAULT_PLAYBACK_SPEED) {
    const ctx = getOrCreateAudioContext()
    if (!ctx || getSeriesLength(samplesChunk) < 2) return
    const built = buildAudioBuffer(ctx, samplesChunk, samplingRateHz)
    if (!built) return
    return startBufferSource(ctx, built.buffer, 0, playbackRate) ?? undefined
}
