import Channel from "../../persistence/dao/channel.dao.js"
import { encodeSamplesToFloat32Blob } from "./samples-blob.util.js"

function toNumber(v) {
    if (v === null || v === undefined) return null
    if (typeof v === "number") return Number.isFinite(v) ? v : null
    let s = String(v).trim()
    if (!s) return null
    s = s.replace(/\s+/g, "")
    if (s.includes(",") && s.includes(".")) {
        s = s.replace(/,/g, "")
    } else if (s.includes(",")) {
        s = s.replace(/,/g, ".")
    }
    const num = parseFloat(s)
    return isNaN(num) ? null : num
}

function findDataKey(data, baseKey) {
    const patterns = [
        `${baseKey}(mV)<1920>`,
        `${baseKey}(mV)<96000>`,
        `${baseKey}(µV)<1920>`,
        `${baseKey}(µV)<96000>`,
        `${baseKey}<1920>`,
        `${baseKey}<96000>`,
        `${baseKey}(mV)`,
        `${baseKey}(µV)`,
        baseKey
    ]
    for (const pattern of patterns) {
        const foundKey = Object.keys(data).find(k => k.trim().toLowerCase() === pattern.trim().toLowerCase())
        if (foundKey) return { key: foundKey, value: data[foundKey] }
    }
    const normalizedBase = baseKey.replace(/\s+/g, " ").trim().toLowerCase()
    for (const [k, v] of Object.entries(data)) {
        const normalizedKey = k.replace(/\s+/g, " ").trim().toLowerCase()
        if (normalizedKey.includes(normalizedBase)) {
            return { key: k, value: v }
        }
    }
    return null
}

function getUnitScale(valueObj) {
    const adcKey = Object.keys(valueObj).find(k => k.toLowerCase().includes("adc unit"))
    if (!adcKey) return 1.0
    const val = toNumber(valueObj[adcKey])
    if (isNaN(val)) return 1.0
    const keyLower = adcKey.toLowerCase()
    if (keyLower.includes("mv")) {
        return val * 1000.0
    }
    return val
}

function deriveScale(matchedKey, dataObj, containerObj) {
    const keyStr = (matchedKey || "").toLowerCase()
    if (keyStr.includes("(µv)") || keyStr.includes("(uv)")) return 1.0
    if (keyStr.includes("(mv)")) return 1000.0
    let scale = getUnitScale(dataObj || {})
    if (scale !== 1.0) return scale
    scale = getUnitScale(containerObj || {})
    return scale || 1.0
}

function extractDeclaredCount(matchedKey) {
    if (!matchedKey) return 0
    const m = String(matchedKey).match(/<(\d+)>/)
    return m ? parseInt(m[1], 10) : 0
}

function parseRawSamples(raw, scale = 1.0, matchedKey = null) {
    if (!raw) return []
    const expectedCount = extractDeclaredCount(matchedKey)
    let arr = []
    if (typeof raw === "string") {
        let trimmed = raw.trim()
        if (trimmed.startsWith("[")) {
            try {
                arr = JSON.parse(trimmed)
            } catch {
                arr = trimmed.split(",").map(v => parseFloat(v))
            }
        } else if (trimmed.includes(",")) {
            const tokens = trimmed.split(",").map(v => v.trim()).filter(v => v.length > 0)
            if (expectedCount > 0 && tokens.length > expectedCount) {
                let idx = 0
                while (idx < tokens.length) {
                    const remainingTokens = tokens.length - idx
                    const remainingExpected = Math.max(0, expectedCount - arr.length)
                    if (
                        remainingTokens > remainingExpected &&
                        idx + 1 < tokens.length &&
                        !tokens[idx].includes(".") &&
                        /^\d+$/.test(tokens[idx + 1]) &&
                        /^[+-]?\d+$/.test(tokens[idx])
                    ) {
                        const num = parseFloat(`${tokens[idx]}.${tokens[idx + 1]}`)
                        if (!isNaN(num)) arr.push(num === 0 ? 0 : num)
                        idx += 2
                    } else {
                        const num = parseFloat(tokens[idx])
                        if (!isNaN(num)) arr.push(num === 0 ? 0 : num)
                        idx += 1
                    }
                }
            } else {
                arr = tokens.map(v => parseFloat(v)).filter(v => !isNaN(v))
            }
        } else {
            const single = parseFloat(trimmed)
            if (!isNaN(single)) arr = [single]
        }
    } else if (Array.isArray(raw)) {
        arr = raw.map(v => parseFloat(v))
    }
    return arr.map(v => Number((v * scale).toFixed(8)))
}

function assertSampleCountMatchesDuration(sectionName, sampleCount, subsampledKhz, sweepDurationMs) {
    if (!(subsampledKhz > 0) || !(sweepDurationMs > 0)) return
    const expectedCount = Math.round(subsampledKhz * sweepDurationMs)
    if (expectedCount > 0 && sampleCount !== expectedCount) {
        throw new Error(
            `Sample count mismatch in ${sectionName}: read ${sampleCount} samples, expected ${expectedCount} ` +
            `(Subsampled=${subsampledKhz} kHz * Sweep Duration=${sweepDurationMs} ms)`
        )
    }
}

export function extractChannelsFromJson(jsonData, sessionId) {
    const channels = []
    const traceSweeps = []
    const longTraceSweeps = []
    let lastChannelNumber = null

    function walk(obj) {
        if (!obj || typeof obj !== "object") return
        for (const [_, value] of Object.entries(obj)) {
            if (!value || typeof value !== "object") continue

            if ("LongTrace Data" in value) {
                const data = value["LongTrace Data"]
                const chKey = findDataKey(data, 'Channel number')?.value || findDataKey(value, 'Channel number')?.value
                const channelNumber = parseInt(chKey) || lastChannelNumber || 1
                lastChannelNumber = channelNumber
                const found = findDataKey(data, "LongTrace Data") || findDataKey(data, "Sweep Data")
                if (found && found.value) {
                    const scale = deriveScale(found?.key || null, data, value)
                    const samples = parseRawSamples(found?.value, scale, found?.key || null)
                    if (samples.length > 0) {
                        const subKhz = toNumber(data["Subsampled(kHz)"]) ?? toNumber(data["Sampling Frequency(kHz)"]) ?? null
                        const durationMs = subKhz ? (samples.length / subKhz) : (toNumber(data["Sweep Duration(ms)"]) ?? null)
                        longTraceSweeps.push({
                            channelNumber,
                            samples,
                            subsampledKhz: subKhz,
                            samplingFrequencyKhz: toNumber(data["Sampling Frequency(kHz)"]) ?? subKhz,
                            durationMs
                        })
                    }
                }
            } else if ("Trace Data" in value) {
                const data = value["Trace Data"]
                const chKey = findDataKey(data, 'Channel number')?.value || findDataKey(value, 'Channel number')?.value
                const channelNumber = parseInt(chKey) || lastChannelNumber || 1
                lastChannelNumber = channelNumber
                const found = findDataKey(data, "Sweep Data")
                if (found && found.value) {
                    const scale = deriveScale(found?.key || null, data, value)
                    const samples = parseRawSamples(found?.value, scale, found?.key || null)
                    const samplingFrequency = toNumber(data["Sampling Frequency(kHz)"]) ?? null
                    const subsampled = toNumber(data["Subsampled(kHz)"]) ?? samplingFrequency
                    const duration = toNumber(data["Sweep Duration(ms)"]) ?? null
                    assertSampleCountMatchesDuration("Trace Data", samples.length, subsampled, duration)
                    traceSweeps.push({
                        channelNumber,
                        samples,
                        samplingFrequency,
                        subsampled,
                        duration,
                    })
                }
            } else if ("Store Data" in value) {
                const data = value["Store Data"];
                const channelNumber = parseInt(data["Channel Number"]) || lastChannelNumber || 1;
                lastChannelNumber = channelNumber;
                const found = findDataKey(data, "Averaged Data")
                if (found && found.value) {
                    const scale = deriveScale(found?.key || null, data, value)
                    const samples = parseRawSamples(found?.value, scale, found?.key || null)
                    const samplingFrequency = toNumber(data["Sampling Frequency(kHz)"]) ?? null
                    const subsampled = toNumber(data["Subsampled(kHz)"]) ?? samplingFrequency
                    const duration = toNumber(data["Sweep Duration(ms)"]) ?? null
                    assertSampleCountMatchesDuration("Store Data", samples.length, subsampled, duration)
                    const ch = new Channel(
                        null,
                        sessionId,
                        channelNumber,
                        "Averaged Data",
                        encodeSamplesToFloat32Blob(samples),
                        samplingFrequency,
                        subsampled,
                        duration,
                        null,
                    );
                    channels.push(ch);
                }
            }

            walk(value)
        }
    }
    walk(jsonData)

    if (longTraceSweeps.length > 0) {
        const longTraceByChannel = {}
        for (const lt of longTraceSweeps) {
            const chNum = lt.channelNumber
            if (!longTraceByChannel[chNum]) longTraceByChannel[chNum] = []
            longTraceByChannel[chNum].push(lt)
        }
        for (const [chNumStr, lts] of Object.entries(longTraceByChannel)) {
            const first = lts[0]
            const combinedSamples = lts.flatMap(s => s.samples)
            const subKhz = first.subsampledKhz || 19.2
            const totalDurationMs = combinedSamples.length / subKhz
            const ltChannel = new Channel(
                null,
                sessionId,
                parseInt(chNumStr),
                'LongTrace Data',
                encodeSamplesToFloat32Blob(combinedSamples),
                first.samplingFrequencyKhz,
                first.subsampledKhz,
                totalDurationMs
            )
            channels.push(ltChannel)
        }
    }

    if (traceSweeps.length > 0) {
        const sweepsByChannel = {}
        for (const sweep of traceSweeps) {
            const chNum = sweep.channelNumber
            if (!sweepsByChannel[chNum]) sweepsByChannel[chNum] = []
            sweepsByChannel[chNum].push(sweep)
        }
        for (const [chNumStr, sweeps] of Object.entries(sweepsByChannel)) {
            const firstTrace = sweeps[0]
            const combinedSamples = sweeps.flatMap(sweep => sweep.samples)
            const subKhz = firstTrace.subsampled || 19.2
            const totalDurationMs = combinedSamples.length / subKhz
            const combinedTraceChannel = new Channel(
                null,
                sessionId,
                parseInt(chNumStr),
                'Trace Data',
                encodeSamplesToFloat32Blob(combinedSamples),
                firstTrace.samplingFrequency,
                firstTrace.subsampled,
                totalDurationMs
            )
            channels.push(combinedTraceChannel)
        }
    }

    return channels
}
