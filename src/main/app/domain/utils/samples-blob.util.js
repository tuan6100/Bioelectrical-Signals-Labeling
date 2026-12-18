/**
 * Binary Float32 little-endian BLOB codec for channel raw_samples_uv storage.
 * Provides ~2x smaller DB footprint and zero-parse channel loading, while
 * transparently decoding legacy JSON TEXT rows when encountered.
 */

export function encodeSamplesToFloat32Blob(samples) {
    if (samples == null) {
        return Buffer.alloc(0);
    }
    if (Buffer.isBuffer(samples)) {
        return samples;
    }
    if (samples instanceof Float32Array) {
        return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    }
    if (samples instanceof Uint8Array) {
        return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    }
    if (ArrayBuffer.isView(samples) || Array.isArray(samples)) {
        const f32 = Float32Array.from(samples);
        return Buffer.from(f32.buffer);
    }
    if (typeof samples === 'string') {
        const arr = parseLegacyJsonSamples(samples);
        const f32 = Float32Array.from(arr);
        return Buffer.from(f32.buffer);
    }
    throw new TypeError(`Unsupported samples format for Float32 BLOB encoding: ${typeof samples}`);
}

export function decodeSamplesFromStorage(raw) {
    if (raw == null) {
        return new Float32Array(0);
    }
    if (Buffer.isBuffer(raw)) {
        if (raw.byteLength === 0) return new Float32Array(0);
        if (raw.byteLength % 4 !== 0) {
            throw new Error(`Corrupted Float32 BLOB: byteLength ${raw.byteLength} is not a multiple of 4`);
        }
        if (raw.byteOffset % 4 === 0) {
            return new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
        }
        const aligned = Buffer.allocUnsafe(raw.byteLength);
        raw.copy(aligned);
        return new Float32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
    }
    if (raw instanceof Float32Array || raw instanceof Float64Array) {
        return raw;
    }
    if (raw instanceof Uint8Array) {
        const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
        return decodeSamplesFromStorage(buf);
    }
    if (typeof raw === 'string') {
        return parseLegacyJsonSamples(raw);
    }
    if (Array.isArray(raw)) {
        return raw;
    }
    return new Float32Array(0);
}

export function parseLegacyJsonSamples(rawStr) {
    let parsed = rawStr.trim().replace(/^\uFEFF/, '');
    if (!parsed) return [];
    while (typeof parsed === 'string') {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            // Fallback for comma-separated string without brackets
            return parsed
                .replace(/^\[|\]$/g, '')
                .split(',')
                .map(v => parseFloat(v.trim()))
                .filter(v => Number.isFinite(v));
        }
    }
    if (Array.isArray(parsed)) return parsed;
    return typeof parsed === 'number' && Number.isFinite(parsed) ? [parsed] : [];
}
