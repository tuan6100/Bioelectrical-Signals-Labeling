export const DIVS = 10;
export const TIME_PER_DIV_MS = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];
export const UV_PER_DIV = [5, 10, 20, 50, 100, 200, 500, 1000, 2000];

/**
 * Next level strictly below (dir < 0) or above (dir > 0) `current`; null past either end of the scale.
 */
export function stepLevel(levels, current, dir) {
    const eps = 1e-9;
    const next = dir < 0
        ? [...levels].reverse().find(v => v < current - eps)
        : levels.find(v => v > current + eps);
    return next ?? null;
}

/**
 * Peak-to-peak amplitude of time-sorted samples ({time, value}) inside [startMs, endMs]; null if none.
 */
export function peakToPeak(samples, startMs, endMs) {
    if (!samples?.length) return null;
    let lo = 0, hi = samples.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (samples[mid].time < startMs) lo = mid + 1;
        else hi = mid;
    }
    let min = Infinity, max = -Infinity;
    for (let i = lo; i < samples.length && samples[i].time <= endMs; i++) {
        const v = samples[i].value;
        if (v < min) min = v;
        if (v > max) max = v;
    }
    return max >= min ? max - min : null;
}
