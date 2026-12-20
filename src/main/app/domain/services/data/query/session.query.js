import Channel from "../../../../persistence/dao/channel.dao.js";
import Session from "../../../../persistence/dao/session.dao.js";
import { buildSignalPoints, isNativeAvailable } from "../../../../binding/index.js";
import { decodeSamplesFromStorage } from "../../../utils/samples-blob.util.js";

export function getDefaultSession(sessionId) {
    const session =  Session.findAllRelatedById(sessionId)
    const defaultChannelId = Channel.findChannelIdBySessionIdAndChanelNumber(sessionId, 1)
    const defaultChannelSignal = defaultChannelId ? getChannelSignal(defaultChannelId) : null
    let dataType = 'Unknown'
    if (defaultChannelId) {
        const ch = Channel.findOneById(defaultChannelId)
        if (ch) dataType = ch.dataType
    }
    return {
        session: session,
        defaultChannel: {
            channelId: defaultChannelId,
            name: dataType,
            signal: defaultChannelSignal
        }
    }
}

export function getChannelSignal(channelId) {
    if (channelId == null) {
        throw new Error('Channel ID must be provided')
    }
    const rows = Channel.findSamplesById(channelId)
    if (!rows || rows.length === 0) return null
    const first = rows[0]
    const raw = first.raw_samples_uv

    const freqKHz = (first.subsampled_khz > 0 ? first.subsampled_khz : null)
        ?? (first.sampling_frequency_khz > 0 ? first.sampling_frequency_khz : null)
    let freqHz = (freqKHz ?? 0) * 1000
    let durationMs = first.duration_ms > 0 ? first.duration_ms : null

    let timeSeries = null
    if (isNativeAvailable && (Buffer.isBuffer(raw) || typeof raw === 'string')) {
        try {
            const start = performance.now()
            timeSeries = buildSignalPoints(raw, freqHz, durationMs || 0)
            const end = performance.now();
            console.debug(`Time taken to execute native timeSeries calculation is ${end - start}ms.`)
        } catch (err) {
            console.warn('Native buildSignalPoints fallback to JS:', err)
        }
    }

    if ((!timeSeries || timeSeries.length === 0) && raw) {
        const start = performance.now()
        let samplesArr = []
        try {
            samplesArr = decodeSamplesFromStorage(raw)
        } catch (e) {
            throw new Error(`Failed to parse channel samples for channelId=${channelId}: ${e.message}`)
        }

        if ((!freqHz || freqHz <= 0) && durationMs && samplesArr.length > 1) {
            const dt = durationMs / samplesArr.length
            freqHz = 1000 / dt
        }
        if (!durationMs && freqHz && samplesArr.length > 0) {
            durationMs = (samplesArr.length / freqHz) * 1000
        }

        const dtMs = freqHz ? 1000 / freqHz : (durationMs && samplesArr.length ? durationMs / samplesArr.length : 1)
        const len = samplesArr.length
        const times = new Float64Array(len)
        const values = new Float64Array(len)
        for (let index = 0; index < len; index++) {
            times[index] = Math.round(index * dtMs * 1000) / 1000
            values[index] = -samplesArr[index]
        }
        timeSeries = { times, values, length: len }
        const end = performance.now();
        console.debug(`Time taken to execute NodeJS timeSeries calculation is ${end - start}ms.`)
    }
    if (!timeSeries) {
        timeSeries = { times: new Float64Array(0), values: new Float64Array(0), length: 0 }
    }
    const sampleCount = timeSeries.length
    if ((!freqHz || freqHz <= 0) && durationMs && sampleCount > 1) {
        freqHz = 1000 / (durationMs / sampleCount)
    }
    if (!durationMs && freqHz && sampleCount > 0) {
        durationMs = (sampleCount / freqHz) * 1000
    }
    const seen = new Set()
    let annotations = rows.reduce((acc, r) => {
        if (!r.annotation_id) return acc
        if (seen.has(r.annotation_id)) return acc
        seen.add(r.annotation_id)
        acc.push({
            annotationId: r.annotation_id,
            startTimeMs: r.start_time_ms,
            endTimeMs: r.end_time_ms,
            note: r.note ?? null,
            needsRevision: r.needs_revision === 1,
            label: r.label_id ? { labelId: r.label_id, name: r.label_name } : null
        })
        return acc
    }, [])
    return {
        samplingRateHz: freqHz || null,
        durationMs: durationMs,
        samples: timeSeries,
        annotations
    }
}

export function getAllSessions() {
    const rows =  Session.findAll()
    return rows.map(r => ({
        sessionId: r.session_id,
        patient: {
            id: r.patient_id,
            name: r.patient_name
        },
        measurementType: r.measurement_type,
        startTime: r.start_time,
        endTime: r.end_time,
        status: r.status,
        inputFileName: r.input_file_name,
        updatedAt: new Date(r.updated_at).toLocaleString('en-US', {timeZone: 'Asia/Ho_Chi_Minh'})
    }))
}

export function getSessionsByPatientId(patientId) {
    const rows =  Session.findByPatientId(patientId)
    return rows.map(s => ({
        sessionId: s.sessionId,
        patientId: s.patientId,
        measurementType: s.measurementType,
        startTime: s.startTime,
        endTime: s.endTime,
        inputFileName: s.inputFileName,
        updatedAt: s.updatedAt
    }))
}

export function getInputFileName(sessionId) {
    const session = Session.findOneById(sessionId)
    if (!session) {
        throw new Error(`Session with ID ${sessionId} not found`)
    }
    return session.inputFileName
}