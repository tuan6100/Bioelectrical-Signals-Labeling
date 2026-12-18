import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import CRC32 from 'crc-32';

const require = createRequire(import.meta.url);
const native = require(path.resolve('build/Release/biosignal_native.node'));

function parseArgs(argv) {
    const opts = {
        dir: null,
        recursive: false,
        runs: 5,
        warmup: 1,
        threads: [1, 2, 4, 8, 0], // 0 = auto (hardware_concurrency)
        chunkSize: Math.max(4, Math.min(os.cpus()?.length || 8, 12)),
        csv: null,
        skipJs: false,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--dir' && argv[i + 1]) opts.dir = argv[++i];
        else if (arg === '--recursive') opts.recursive = true;
        else if (arg === '--runs' && argv[i + 1]) opts.runs = Math.max(1, parseInt(argv[++i], 10));
        else if (arg === '--warmup' && argv[i + 1]) opts.warmup = Math.max(0, parseInt(argv[++i], 10));
        else if (arg === '--chunk' && argv[i + 1]) opts.chunkSize = Math.max(1, parseInt(argv[++i], 10));
        else if (arg === '--csv' && argv[i + 1]) opts.csv = argv[++i];
        else if (arg === '--skip-js') opts.skipJs = true;
        else if (arg === '--threads' && argv[i + 1]) {
            opts.threads = argv[++i]
                .split(',')
                .map(s => (s.trim().toLowerCase() === 'auto' ? 0 : parseInt(s.trim(), 10)))
                .filter(n => Number.isFinite(n) && n >= 0);
        } else if (arg === '--help' || arg === '-h') {
            console.log(`Usage: node scripts/benchmark-parsers.mjs --dir <folder> [options]

Options:
  --dir <path>         Directory containing Natus .txt files (required)
  --recursive          Scan subdirectories recursively (default: false)
  --runs <N>           Number of timed runs per mode (default: 5)
  --warmup <W>         Number of untimed warmup runs per mode (default: 1)
  --threads <list>     Comma-separated thread counts for MT scaling (default: 1,2,4,8,auto)
  --chunk <C>          Chunk size for chunked batch mode (default: clamp(cpus, 4..12))
  --csv <path>         Write summary metrics to a CSV file
  --skip-js            Skip Pure JS baseline (faster on huge datasets)
`);
            process.exit(0);
        }
    }
    if (!opts.dir) {
        console.error('Error: --dir <path> is required. Use --help for usage.');
        process.exit(1);
    }
    return opts;
}

function collectTxtFiles(dir, recursive) {
    const files = [];
    const walk = (d) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, entry.name);
            if (entry.isDirectory()) {
                if (recursive) walk(full);
            } else if (entry.name.toLowerCase().endsWith('.txt')) {
                files.push(full);
            }
        }
    };
    walk(dir);
    files.sort();
    return files;
}

function jsToNumber(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    let s = String(v).trim();
    if (!s) return null;
    s = s.replace(/\s+/g, '');
    if (s.includes(',') && s.includes('.')) s = s.replace(/,/g, '');
    else if (s.includes(',')) s = s.replace(/,/g, '.');
    const num = parseFloat(s);
    return Number.isNaN(num) ? null : num;
}

function jsFindDataKey(data, baseKey) {
    const normalizedBase = baseKey.replace(/\s+/g, ' ').trim().toLowerCase();
    for (const [k, v] of Object.entries(data)) {
        if (k.replace(/\s+/g, ' ').trim().toLowerCase().includes(normalizedBase)) {
            return { key: k, value: v };
        }
    }
    return null;
}

function jsGetUnitScale(obj) {
    const adcKey = Object.keys(obj || {}).find(k => k.toLowerCase().includes('adc unit'));
    if (!adcKey) return 1.0;
    const val = jsToNumber(obj[adcKey]);
    if (val === null) return 1.0;
    return adcKey.toLowerCase().includes('mv') ? val * 1000.0 : val;
}

function jsDeriveScale(matchedKey, dataObj, containerObj) {
    const keyStr = (matchedKey || '').toLowerCase();
    if (keyStr.includes('(µv)') || keyStr.includes('(uv)')) return 1.0;
    if (keyStr.includes('(mv)')) return 1000.0;
    const s1 = jsGetUnitScale(dataObj);
    if (s1 !== 1.0) return s1;
    return jsGetUnitScale(containerObj) || 1.0;
}

function jsParseRawSamples(raw, scale, matchedKey) {
    if (!raw) return [];
    const m = String(matchedKey || '').match(/<(\d+)>/);
    const expectedCount = m ? parseInt(m[1], 10) : 0;
    const trimmed = String(raw).trim();
    let arr = [];
    if (trimmed.includes(',')) {
        const tokens = trimmed.split(',').map(v => v.trim()).filter(v => v.length > 0);
        if (expectedCount > 0 && tokens.length > expectedCount) {
            let idx = 0;
            while (idx < tokens.length) {
                const remTok = tokens.length - idx;
                const remExp = Math.max(0, expectedCount - arr.length);
                if (
                    remTok > remExp &&
                    idx + 1 < tokens.length &&
                    !tokens[idx].includes('.') &&
                    /^\d+$/.test(tokens[idx + 1]) &&
                    /^[+-]?\d+$/.test(tokens[idx])
                ) {
                    const num = parseFloat(`${tokens[idx]}.${tokens[idx + 1]}`);
                    if (!Number.isNaN(num)) arr.push(num === 0 ? 0 : num);
                    idx += 2;
                } else {
                    const num = parseFloat(tokens[idx]);
                    if (!Number.isNaN(num)) arr.push(num === 0 ? 0 : num);
                    idx += 1;
                }
            }
        } else {
            arr = tokens.map(v => parseFloat(v)).filter(v => !Number.isNaN(v));
        }
    } else {
        const single = parseFloat(trimmed);
        if (!Number.isNaN(single)) arr = [single];
    }
    return arr.map(v => Number((v * scale).toFixed(8)));
}

function jsParseValue(val) {
    return /^-?\d+,\d+$/.test(val) ? val.replace(',', '.') : val;
}

function jsSetDeepByName(obj, pathStr, sectionName) {
    const parts = pathStr.split('.');
    let current = obj;
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (!current[p]) current[p] = {};
        current = current[p];
    }
    if (!current[sectionName]) current[sectionName] = {};
    return current[sectionName];
}

async function parseFileJsFullPipeline(filePath) {
    let rawContent = await fsp.readFile(filePath, { encoding: 'utf-16le', flag: 'r' });
    if (rawContent.charCodeAt(0) === 0xFEFF) rawContent = rawContent.slice(1);
    const contentHash = ((CRC32.str(rawContent) >>> 0)).toString(16).padStart(8, '0');
    const normalized = rawContent.replace(/\r\n|\r|\n/g, '\n');

    const headLines = normalized.split('\n', 5);
    const isNatus = headLines.some(l => {
        const ll = l.toLowerCase();
        return ll.includes('viking v.') && ll.includes('natus');
    });

    const joined = normalized.replace(/\/\r?\n/g, ',');
    const lines = joined.split(/\r?\n/);
    const tree = {};
    let currentObj = null;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith(';') || line.startsWith('...')) continue;
        const sectionMatch = line.match(/^\[([\d.]+)\s*-\s*([^\]]+)]/);
        if (sectionMatch) {
            const [, pathStr, name] = sectionMatch;
            const rest = line.slice(sectionMatch[0].length).trim();
            currentObj = jsSetDeepByName(tree, pathStr, name);
            if (rest) {
                const kvInline = rest.match(/^([^=]+)=(.*)$/);
                if (kvInline) currentObj[kvInline[1].trim()] = jsParseValue(kvInline[2].trim());
            }
            continue;
        }
        const kvMatch = line.match(/^([^=]+)=(.*)$/);
        if (kvMatch) {
            const [, key, value] = kvMatch;
            if (currentObj) currentObj[key.trim()] = jsParseValue(value.trim());
            else tree[key.trim()] = jsParseValue(value.trim());
        }
    }

    const channels = [];
    const traceSweeps = [];
    const longTraceSweeps = [];
    let lastChannelNumber = 1;

    function walk(obj) {
        if (!obj || typeof obj !== 'object') return;
        for (const value of Object.values(obj)) {
            if (!value || typeof value !== 'object') continue;
            if ('LongTrace Data' in value) {
                const data = value['LongTrace Data'];
                const chKey = jsFindDataKey(data, 'Channel number')?.value || jsFindDataKey(value, 'Channel number')?.value;
                const channelNumber = parseInt(chKey, 10) || lastChannelNumber || 1;
                lastChannelNumber = channelNumber;
                const found = jsFindDataKey(data, 'LongTrace Data') || jsFindDataKey(data, 'Sweep Data');
                if (found && found.value) {
                    const scale = jsDeriveScale(found.key, data, value);
                    const samples = jsParseRawSamples(found.value, scale, found.key);
                    if (samples.length > 0) {
                        const subKhz = jsToNumber(data['Subsampled(kHz)']) ?? jsToNumber(data['Sampling Frequency(kHz)']) ?? 19.2;
                        longTraceSweeps.push({ channelNumber, samples, subKhz, freqKhz: jsToNumber(data['Sampling Frequency(kHz)']) ?? subKhz });
                    }
                }
            } else if ('Trace Data' in value) {
                const data = value['Trace Data'];
                const chKey = jsFindDataKey(data, 'Channel number')?.value || jsFindDataKey(value, 'Channel number')?.value;
                const channelNumber = parseInt(chKey, 10) || lastChannelNumber || 1;
                lastChannelNumber = channelNumber;
                const found = jsFindDataKey(data, 'Sweep Data');
                if (found && found.value) {
                    const scale = jsDeriveScale(found.key, data, value);
                    const samples = jsParseRawSamples(found.value, scale, found.key);
                    const subKhz = jsToNumber(data['Subsampled(kHz)']) ?? jsToNumber(data['Sampling Frequency(kHz)']) ?? 19.2;
                    traceSweeps.push({ channelNumber, samples, subKhz, freqKhz: jsToNumber(data['Sampling Frequency(kHz)']) ?? subKhz });
                }
            } else if ('Store Data' in value) {
                const data = value['Store Data'];
                const channelNumber = parseInt(data['Channel Number'], 10) || lastChannelNumber || 1;
                lastChannelNumber = channelNumber;
                const found = jsFindDataKey(data, 'Averaged Data');
                if (found && found.value) {
                    const scale = jsDeriveScale(found.key, data, value);
                    const samples = jsParseRawSamples(found.value, scale, found.key);
                    const subKhz = jsToNumber(data['Subsampled(kHz)']) ?? jsToNumber(data['Sampling Frequency(kHz)']) ?? 19.2;
                    const durMs = jsToNumber(data['Sweep Duration(ms)']) ?? (samples.length / subKhz);
                    channels.push({
                        channelNumber,
                        dataType: 'Averaged Data',
                        samples,
                        samplesFloat32Buffer: Buffer.from(Float32Array.from(samples).buffer),
                        subsampledKhz: subKhz,
                        durationMs: durMs,
                    });
                }
            }
            walk(value);
        }
    }
    walk(tree);

    const groupAndPush = (list, dataType) => {
        if (list.length === 0) return;
        const grouped = new Map();
        for (const item of list) {
            if (!grouped.has(item.channelNumber)) grouped.set(item.channelNumber, []);
            grouped.get(item.channelNumber).push(item);
        }
        for (const [chNum, sweeps] of grouped.entries()) {
            const combined = sweeps.flatMap(s => s.samples);
            const subKhz = sweeps[0].subKhz || 19.2;
            channels.push({
                channelNumber: chNum,
                dataType,
                samples: combined,
                samplesFloat32Buffer: Buffer.from(Float32Array.from(combined).buffer),
                subsampledKhz: subKhz,
                durationMs: combined.length / subKhz,
            });
        }
    };
    groupAndPush(longTraceSweeps, 'LongTrace Data');
    groupAndPush(traceSweeps, 'Trace Data');

    return { isNatus, contentHash, channels };
}

function computeStats(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const n = sorted.length;
    const mean = sorted.reduce((a, b) => a + b, 0) / n;
    const variance = sorted.reduce((a, v) => a + (v - mean) ** 2, 0) / n;
    const std = Math.sqrt(variance);
    const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
    const p95Idx = Math.min(n - 1, Math.ceil(n * 0.95) - 1);
    return {
        min: sorted[0],
        median,
        mean,
        std,
        p95: sorted[p95Idx],
        max: sorted[n - 1],
    };
}

async function runModeBenchmark(label, fn, runs, warmup) {
    for (let w = 0; w < warmup; w++) {
        await fn();
    }

    const timings = [];
    let maxLoopDelayMs = 0;
    let peakRssMB = 0;

    for (let r = 0; r < runs; r++) {
        if (global.gc) global.gc();
        const h = monitorEventLoopDelay({ resolution: 1 });
        h.enable();

        const t0 = performance.now();
        await fn();
        const elapsed = performance.now() - t0;

        // Yield once so monitorEventLoopDelay captures synchronous main-thread stalls too
        await new Promise(resolve => setImmediate(resolve));
        h.disable();
        const rssMB = process.memoryUsage().rss / 1048576;
        if (rssMB > peakRssMB) peakRssMB = rssMB;
        const loopMaxMs = h.max / 1e6;
        if (Number.isFinite(loopMaxMs) && loopMaxMs > maxLoopDelayMs) {
            maxLoopDelayMs = loopMaxMs;
        }
        timings.push(elapsed);
    }

    return {
        label,
        stats: computeStats(timings),
        peakRssMB,
        maxLoopDelayMs,
    };
}

async function verifyParity(files, skipJs) {
    const scalarRes = files.map(f => native.parseNatusFile(f));
    const simdSingleRes = files.map(f => native.parseNatusFileSimd(f, true));
    const simdBatchRes = await native.parseNatusFilesBatchSimdAsync(files, 0, true);

    let diffs = 0;
    let maxAbsErr = 0;
    let totalSamples = 0;

    for (let i = 0; i < files.length; i++) {
        const a = scalarRes[i];
        const b = simdSingleRes[i];
        const cWrap = simdBatchRes[i];
        if (!cWrap.ok) {
            console.error(`[Parity FAIL] Batch error on ${path.basename(files[i])}: ${cWrap.error}`);
            diffs++;
            continue;
        }
        const c = cWrap.result;
        if (
            a.contentHash !== b.contentHash ||
            a.contentHash !== c.contentHash ||
            a.isNatus !== b.isNatus ||
            a.channels.length !== b.channels.length ||
            a.channels.length !== c.channels.length
        ) {
            console.error(`[Parity FAIL] Header/channel mismatch on ${path.basename(files[i])}`);
            diffs++;
            continue;
        }
        for (let ch = 0; ch < a.channels.length; ch++) {
            const ca = a.channels[ch];
            const cb = b.channels[ch];
            const cc = c.channels[ch];
            totalSamples += ca.samples.length;
            if (ca.samples.length !== cb.samples.length || ca.samples.length !== cc.samples.length) {
                console.error(`[Parity FAIL] Sample length mismatch on ${path.basename(files[i])} ch=${ch}`);
                diffs++;
                continue;
            }
            for (let s = 0; s < ca.samples.length; s++) {
                const err = Math.max(Math.abs(ca.samples[s] - cb.samples[s]), Math.abs(ca.samples[s] - cc.samples[s]));
                if (err > maxAbsErr) maxAbsErr = err;
                if (err > 1e-8) {
                    console.error(`[Parity FAIL] Sample value mismatch on ${path.basename(files[i])} ch=${ch} idx=${s}`);
                    diffs++;
                    break;
                }
            }
        }
    }

    if (!skipJs && files.length > 0) {
        // Spot-check JS vs Native on the first 3 files to confirm sample parity
        for (let i = 0; i < Math.min(3, files.length); i++) {
            const jsRes = await parseFileJsFullPipeline(files[i]);
            const natRes = scalarRes[i];
            if (jsRes.channels.length !== natRes.channels.length) {
                console.warn(`[JS Parity Warn] Channel count diff on ${path.basename(files[i])}: JS=${jsRes.channels.length} Native=${natRes.channels.length}`);
            } else {
                for (let ch = 0; ch < natRes.channels.length; ch++) {
                    if (jsRes.channels[ch].samples.length !== natRes.channels[ch].samples.length) {
                        console.warn(`[JS Parity Warn] Sample count diff on ${path.basename(files[i])} ch=${ch}`);
                    }
                }
            }
        }
    }

    return { diffs, maxAbsErr, totalSamples };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const files = collectTxtFiles(opts.dir, opts.recursive);
    if (files.length === 0) {
        console.error(`No .txt files found in: ${opts.dir}`);
        process.exit(1);
    }

    const sizesBytes = files.map(f => fs.statSync(f).size);
    const totalBytes = sizesBytes.reduce((a, b) => a + b, 0);
    const totalMB = totalBytes / 1048576;
    const sizeStatsMB = computeStats(sizesBytes.map(b => b / 1048576));
    const cpus = os.cpus();
    const caps = native.getSimdCapabilities();

    console.log('## Benchmark Environment & Dataset\n');
    console.log(`- **CPU**: ${cpus[0]?.model?.trim() || 'Unknown'} (${cpus.length} logical threads)`);
    console.log(`- **RAM**: ${(os.totalmem() / 1073741824).toFixed(1)} GB | **OS**: ${os.platform()} ${os.release()} (${os.arch()})`);
    console.log(`- **Node.js**: ${process.version} | **AVX2**: \`${caps.avx2}\``);
    console.log(`- **Dataset**: ${files.length} files, **${totalMB.toFixed(2)} MB** total (min ${sizeStatsMB.min.toFixed(2)} MB, median ${sizeStatsMB.median.toFixed(2)} MB, max ${sizeStatsMB.max.toFixed(2)} MB)`);
    console.log(`- **Protocol**: ${opts.warmup} warmup run(s), ${opts.runs} timed run(s), chunkSize=${opts.chunkSize}\n`);

    console.log('Running correctness parity check...');
    const parity = await verifyParity(files, opts.skipJs);
    console.log(`- **Parity Gate**: \`diffs = ${parity.diffs}\`, \`maxAbsErr = ${parity.maxAbsErr}\`, **${parity.totalSamples.toLocaleString()}** total samples verified.\n`);
    if (parity.diffs > 0) {
        console.error('Aborting benchmark due to parity failures.');
        process.exit(1);
    }

    const results = [];

    if (!opts.skipJs) {
        results.push(await runModeBenchmark(
            'Pure JS (Full Pipeline, 1 Thread)',
            async () => {
                for (const f of files) {
                    await parseFileJsFullPipeline(f);
                }
            },
            opts.runs,
            opts.warmup
        ));
    }

    results.push(await runModeBenchmark(
        'ScalarNatusParser (1T, sync)',
        () => {
            for (const f of files) native.parseNatusFile(f);
        },
        opts.runs,
        opts.warmup
    ));

    results.push(await runModeBenchmark(
        'SimdNatusParser (1T, sync, +F64)',
        () => {
            for (const f of files) native.parseNatusFileSimd(f, true);
        },
        opts.runs,
        opts.warmup
    ));

    results.push(await runModeBenchmark(
        'SimdNatusParser (1 Thread, sync, Float32-BLOB)',
        () => {
            for (const f of files) native.parseNatusFileSimd(f, false);
        },
        opts.runs,
        opts.warmup
    ));

    for (const t of opts.threads) {
        const tLabel = t === 0 ? `auto(${cpus.length})` : `${t} Threads`;
        results.push(await runModeBenchmark(
            `SimdNatusParser Batch Async (${tLabel}, Float32-BLOB)`,
            async () => {
                await native.parseNatusFilesBatchSimdAsync(files, t, false);
            },
            opts.runs,
            opts.warmup
        ));
    }

    results.push(await runModeBenchmark(
        `SimdNatusParser Chunked Async (chunk=${opts.chunkSize}, auto)`,
        async () => {
            for (let i = 0; i < files.length; i += opts.chunkSize) {
                const chunk = files.slice(i, i + opts.chunkSize);
                await native.parseNatusFilesBatchSimdAsync(chunk, 0, false);
            }
        },
        opts.runs,
        opts.warmup
    ));

    const jsBaseline = results.find(r => r.label.startsWith('Pure JS'))?.stats.median ?? null;
    const scalarBaseline = results.find(r => r.label.startsWith('ScalarNatusParser'))?.stats.median ?? results[0].stats.median;

    console.log('## Results Summary\n');
    console.log('| Mode | Median (ms) | Mean ± Std (ms) | P95 (ms) | Throughput (MB/s) | MSamples/s | vs Scalar | vs JS | Peak RSS (MB) | Max Loop Stall (ms) |');
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');

    const csvRows = [
        ['mode', 'median_ms', 'mean_ms', 'std_ms', 'min_ms', 'p95_ms', 'max_ms', 'mb_per_s', 'msamples_per_s', 'speedup_vs_scalar', 'speedup_vs_js', 'peak_rss_mb', 'max_event_loop_stall_ms'].join(',')
    ];

    for (const r of results) {
        const s = r.stats;
        const mbps = totalMB / (s.median / 1000);
        const msps = (parity.totalSamples / 1e6) / (s.median / 1000);
        const vsScalar = scalarBaseline / s.median;
        const vsJs = jsBaseline ? (jsBaseline / s.median) : null;

        console.log(
            `| ${r.label} | ${s.median.toFixed(1)} | ${s.mean.toFixed(1)} ± ${s.std.toFixed(1)} | ${s.p95.toFixed(1)} | ${mbps.toFixed(1)} | ${msps.toFixed(2)} | ${vsScalar.toFixed(2)}x | ${vsJs ? `${vsJs.toFixed(2)}x` : '—'} | ${r.peakRssMB.toFixed(0)} | ${r.maxLoopDelayMs.toFixed(1)} |`
        );

        csvRows.push([
            `"${r.label}"`,
            s.median.toFixed(2),
            s.mean.toFixed(2),
            s.std.toFixed(2),
            s.min.toFixed(2),
            s.p95.toFixed(2),
            s.max.toFixed(2),
            mbps.toFixed(2),
            msps.toFixed(3),
            vsScalar.toFixed(3),
            vsJs ? vsJs.toFixed(3) : '',
            r.peakRssMB.toFixed(1),
            r.maxLoopDelayMs.toFixed(2),
        ].join(','));
    }

    if (opts.csv) {
        fs.mkdirSync(path.dirname(path.resolve(opts.csv)), { recursive: true });
        fs.writeFileSync(opts.csv, csvRows.join('\n') + '\n', 'utf8');
        console.log(`\nCSV saved to: ${path.resolve(opts.csv)}`);
    }
}

main().catch((err) => {
    console.error('Benchmark failed:', err);
    process.exit(1);
});
