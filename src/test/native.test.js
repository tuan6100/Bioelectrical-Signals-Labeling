import { expect } from 'chai';
import sinon from 'sinon';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { migrate123to124 } from '../main/app/persistence/migrations/123-to-124.js';
import { decodeSamplesFromStorage, encodeSamplesToFloat32Blob } from '../main/app/domain/utils/samples-blob.util.js';

const require = createRequire(import.meta.url);
const native = require('../../build/Release/biosignal_native.node');

describe('native addon integration', function () {
    this.timeout(5000);
    let consoleLogSpy;

    before(() => {
        consoleLogSpy = sinon.spy(console, 'log');
    });

    after(() => {
        if (consoleLogSpy && consoleLogSpy.restore) consoleLogSpy.restore();
    });

    it('calculates CRC32 correctly', () => {
        const testCrcStr = 'hello world';
        const crcResult = native.calculateCRC32(testCrcStr);
        expect(crcResult, 'CRC32 of "hello world" must match standard 0d4a1185').to.equal('0d4a1185');
    });

    it('finds nearest time point', () => {
        const timeSeries = [0.0, 0.052, 0.104, 0.156, 0.208, 0.260];
        const nearest = native.findNearestTimePoint(0.12, timeSeries);
        expect(nearest, 'Nearest time point to 0.12 should be 0.104').to.equal(0.104);
    });

    it('generates a non-empty time series', () => {
        const generatedTs = native.generateTimeSeries(19.2, 1.0);
        expect(generatedTs, 'Generated time series should have a positive numeric length')
            .to.have.property('length').that.is.a('number').and.is.greaterThan(0);
    });

    it('parses Natus text and extracts channel data', () => {
        const mockNatusText = `
; Viking v.22.1 - © 2021 Natus
[1 - Test Info]
Patient ID=PID-999
First Name=Nguyen Van A
Gender=Male
Test=EMG
Acquisition Start Time=08:30:00 SA
Acquisition End Time=08:35:00 SA

[1.1 - Channel 1]
Channel number=1
Sampling Frequency(kHz)=48,0
Subsampled(kHz)=19,2
Sweep Duration(ms)=100

[1.1.1 - LongTrace Data]
Channel number=1
LongTrace Data(µV)<1920>=10.5, 20.25, -30.75, 40.0/
50.5, -60.25
`;

        const parsed = native.parseNatusText(mockNatusText, 'mock.txt');
        expect(parsed, 'Parsed Natus text result should be an object').to.be.an('object');
        expect(parsed.isNatus, 'Parsed text should be recognized as Natus format').to.be.true;
        expect(parsed.channels, 'Parsed text should contain a non-empty channels array').to.be.an('array').that.is.not.empty;

        const ch = parsed.channels[0];
        expect(ch.samples.length, 'First channel should contain 6 parsed samples').to.equal(6);
        expect(ch.samples[0], 'First sample value should be 10.5').to.equal(10.5);
        expect(ch.samples[5], 'Last sample value should be -60.25').to.equal(-60.25);
    });

    it('parses Natus file (utf-16le with BOM)', async () => {
        const mockNatusText = `
; Viking v.22.1 - © 2021 Natus
[1 - Test Info]
Patient ID=PID-999
First Name=Nguyen Van A
Gender=Male
Test=EMG
Acquisition Start Time=08:30:00 SA
Acquisition End Time=08:35:00 SA

[1.1 - Channel 1]
Channel number=1
Sampling Frequency(kHz)=48,0
Subsampled(kHz)=19,2
Sweep Duration(ms)=100

[1.1.1 - LongTrace Data]
Channel number=1
LongTrace Data(µV)<1920>=10.5, 20.25, -30.75, 40.0/
50.5, -60.25
`;

        const tempDir = join(tmpdir(), `biosignal_unicode_${Date.now()}_测试_á`);
        const tempFile = join(tempDir, `test_natus_${Date.now()}.txt`);
        const buf = Buffer.from(mockNatusText, 'utf16le');
        const bomBuf = Buffer.concat([Buffer.from([0xFF, 0xFE]), buf]);
        mkdirSync(tempDir, { recursive: true });
        writeFileSync(tempFile, bomBuf);
        try {
            const fileParsed = native.parseNatusFile(tempFile);
            expect(fileParsed.channels.length, 'UTF-16LE Natus file should contain 1 channel').to.equal(1);
            expect(fileParsed.channels[0].samples.length, 'UTF-16LE Natus channel should contain 6 samples').to.equal(6);
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('inherits Channel Number from parent section and handles sections without channel numbers', () => {
        const mockNatusText = `
; Viking v.22.1 - © 2021 Natus
[1 - Patient Info]
Patient ID=PID-100
First Name=Test User
Gender=Female
Test=EMG

[1.1 - Metadata Only]
Notes=No channel number here or in parent

[2 - Channel Container]
Channel Number=3

[2.1 - Trace Data]
Sampling Frequency(kHz)=19,2
Sweep Data(µV)<3>=1.5, -2.5, 3.5
`;

        for (let i = 0; i < 200; i++) {
            const parsed = native.parseNatusText(mockNatusText, `iter_${i}.txt`);
            expect(parsed.isNatus, `Iteration ${i}: parsed text should be recognized as Natus format`).to.be.true;
            expect(parsed.channels, `Iteration ${i}: should extract exactly 1 channel`).to.have.lengthOf(1);
            expect(parsed.channels[0].channelNumber, `Iteration ${i}: channel should inherit Channel Number 3 from parent section`).to.equal(3);
            expect(Array.from(parsed.channels[0].samples), `Iteration ${i}: channel samples should match [1.5, -2.5, 3.5]`).to.deep.equal([1.5, -2.5, 3.5]);
        }
    });

    it('imports multiple UTF-16LE Natus files consecutively without crashing', async function () {
        this.timeout(15000);
        const fileCount = 50;
        const tempDir = join(tmpdir(), `biosignal_multi_import_${Date.now()}_Xử_lý`);
        mkdirSync(tempDir, { recursive: true });

        try {
            const filePaths = [];
            for (let i = 0; i < fileCount; i++) {
                const content = `; Viking v.22.1 - © 2021 Natus
[1 - Test Info]
Patient ID=PID-${i}
First Name=Patient ${i}
Gender=${i % 2 === 0 ? 'Male' : 'Female'}
Test=EMG
Acquisition Start Time=08:30:00 SA
Acquisition End Time=08:35:00 SA

[1.1 - Unrelated Section]
KeyA=ValueA

[1.2 - LongTrace Data]
Sampling Frequency(kHz)=48,0
Subsampled(kHz)=19,2
LongTrace Data(µV)<6>=${i}.5, 20.25, -30.75, 40.0/
50.5, -60.25

[2 - Parent Channel]
Channel Number=2

[2.1 - Trace Data]
Sampling Frequency(kHz)=10,0
Sweep Data(µV)<3>=1, 2, 3
`;
                const filePath = join(tempDir, `Lê_thị_test_${String(i).padStart(3, '0')}.txt`);
                const bomBuf = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(content, 'utf16le')]);
                writeFileSync(filePath, bomBuf);
                filePaths.push(filePath);
            }

            const results = await Promise.allSettled(
                filePaths.map((fp) => Promise.resolve().then(() => native.parseNatusFile(fp)))
            );

            expect(results, `Batch import should return ${fileCount} settled results`).to.have.lengthOf(fileCount);
            results.forEach((res, i) => {
                expect(res.status, `File ${i} failed: ${res.reason}`).to.equal('fulfilled');
                expect(res.value.isNatus, `File ${i}: should be recognized as Natus format`).to.be.true;
                expect(res.value.metadata.patientId, `File ${i}: patientId should match PID-${i}`).to.equal(`PID-${i}`);
                expect(res.value.channels, `File ${i}: should contain 2 channels`).to.have.lengthOf(2);
                expect(res.value.channels[0].channelNumber, `File ${i}: first channel should default to channel number 1`).to.equal(1);
                expect(res.value.channels[0].samples[0], `File ${i}: first channel first sample should equal ${i + 0.5}`).to.equal(i + 0.5);
                expect(res.value.channels[1].channelNumber, `File ${i}: second channel should inherit parent Channel Number 2`).to.equal(2);
                expect(Array.from(res.value.channels[1].samples), `File ${i}: second channel samples should match [1, 2, 3]`).to.deep.equal([1, 2, 3]);
            });
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('parses double-space Sweep  Data in Trace Data with One ADC unit scaling and exact time steps', () => {
        const mockNatusText = `
; Viking v.22.4.1.123 - © 2020 Natus
[1 - Patient Details]
Patient ID=260811040
First Name=Test Patient
Gender=Female

[1.1.18 - Test Details]
Test=Needle EMG

[1.1.18.1.2.2 - Store Data]
Channel Number=1
One ADC unit (µV)=0.006107
Averaged Data<4>=300,200,350,100
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=19.200000

[1.1.18.1.2.3 - Sweep  Data]
Channel Number=1

[1.1.18.1.2.3.1 - Trace Data]
One ADC unit (µV)=0.305344
Sweep  Data<3>=6,4,7
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=19.200000

[1.1.18.1.2.3.2 - Trace Data]
One ADC unit (µV)=0.305344
Sweep  Data<3>=-10,0,20
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=19.200000
`;
        const parsed = native.parseNatusText(mockNatusText, 'trace_double_space.txt');
        const averaged = parsed.channels.find(c => c.dataType === 'Averaged Data');
        const trace = parsed.channels.find(c => c.dataType === 'Trace Data');

        expect(averaged, 'Store Data should be extracted as Averaged Data').to.exist;
        expect(trace, 'Trace Data sections with double-space "Sweep  Data" key must be extracted').to.exist;
        expect(trace.samples.length, 'Trace Data should combine both 3-sample sweeps into 6 samples').to.equal(6);
        expect(trace.samples[0], 'V[0] should equal 6 * 0.305344').to.be.closeTo(1.832064, 1e-6);
        expect(trace.samples[3], 'V[3] should equal -10 * 0.305344').to.be.closeTo(-3.05344, 1e-6);
        expect(trace.subsampledKhz, 'Trace Data subsampledKhz should be 19.2 kHz').to.equal(19.2);
        expect(trace.durationMs, 'Trace Data durationMs should equal 6 / 19.2 ms').to.be.closeTo(6 / 19.2, 1e-6);

        const points = native.buildSignalPoints(trace.samples, trace.subsampledKhz * 1000, trace.durationMs);
        expect(points.times, 'buildSignalPoints should return a Float64Array of times').to.be.instanceOf(Float64Array);
        expect(points.values, 'buildSignalPoints should return a Float64Array of values').to.be.instanceOf(Float64Array);
        expect(points.length, 'buildSignalPoints should produce 6 time-value points').to.equal(6);
        expect(points.times[0], 't[0] should be 0 ms').to.equal(0);
        expect(points.times[1], 't[1] should be round3(1000 / 19200) = 0.052 ms').to.equal(0.052);
        expect(points.times[2], 't[2] should be round3(2 * 1000 / 19200) = 0.104 ms').to.equal(0.104);
        expect(points.values[0], 'Signal chart value should negate V[0] for clinical polarity').to.be.closeTo(-1.832064, 1e-6);
    });

    it('parses comma-decimal (mV)<N> samples without doubling sample count', () => {
        const mockNatusText = `
; Viking v.22.4 - © 2020 Natus
[1 - Patient Details]
Patient ID=2512171874
First Name=Locale Test
Gender=Male

[1.1.25 - Test Details]
Test=Needle EMG

[1.1.25.1.2.3 - Sweep  Data]
Channel Number=1

[1.1.25.1.2.3.1 - Trace Data]
Sweep  Data(mV)<5>=0,02,-0,35,-4,16,-0,00,1,25
Sampling Frequency(kHz)=48,000000
Subsampled(kHz)=19,200000
`;
        const parsed = native.parseNatusText(mockNatusText, 'comma_decimal_mv.txt');
        const trace = parsed.channels.find(c => c.dataType === 'Trace Data');

        expect(trace, 'Trace Data with comma-decimal (mV) values should be extracted').to.exist;
        expect(trace.samples.length, 'Declared <5> comma-decimal samples must parse into exactly 5 samples').to.equal(5);
        expect(Array.from(trace.samples), 'mV comma-decimal values must convert to µV (* 1000)').to.deep.equal([20, -350, -4160, 0, 1250]);
    });

    it('reads sample counts equal to Subsampled(kHz) * Sweep Duration(ms)', () => {
        const subsampledKhz = 19.2;
        const sweepDurationMs = 100;
        const expectedPerSweep = Math.round(subsampledKhz * sweepDurationMs); // 1920

        const rawAdcSweep = Array.from({ length: expectedPerSweep }, (_, i) => (i % 200) - 100).join(',');
        const commaDecimalSweep = Array.from(
            { length: expectedPerSweep },
            (_, i) => (((i % 100) - 50) / 100).toFixed(2).replace('.', ',')
        ).join(',');

        const rawAdcNatus = `
; Viking v.22.4.1.123 - © 2020 Natus
[1 - Patient Details]
Patient ID=TEST-COUNT-1
First Name=Sample Count Test
Gender=Female

[1.1.1 - Test Details]
Test=Needle EMG

[1.1.1.1.1 - Store Data]
Channel Number=1
One ADC unit (µV)=0.006107
Averaged Data<${expectedPerSweep}>=${rawAdcSweep}
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=${subsampledKhz.toFixed(6)}
Sweep Duration(ms)=${sweepDurationMs}

[1.1.1.1.2 - Sweep  Data]
Channel Number=1

[1.1.1.1.2.1 - Trace Data]
One ADC unit (µV)=0.305344
Sweep  Data<${expectedPerSweep}>=${rawAdcSweep}
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=${subsampledKhz.toFixed(6)}
Sweep Duration(ms)=${sweepDurationMs}

[1.1.1.1.2.2 - Trace Data]
One ADC unit (µV)=0.305344
Sweep  Data<${expectedPerSweep}>=${rawAdcSweep}
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=${subsampledKhz.toFixed(6)}
Sweep Duration(ms)=${sweepDurationMs}
`;

        const parsedRaw = native.parseNatusText(rawAdcNatus, 'count_check_raw.txt');
        const averaged = parsedRaw.channels.find(c => c.dataType === 'Averaged Data');
        const trace = parsedRaw.channels.find(c => c.dataType === 'Trace Data');

        expect(averaged, 'Averaged Data channel should exist').to.exist;
        expect(
            averaged.samples.length,
            `Averaged Data sample count should equal Subsampled(${averaged.subsampledKhz}) * Sweep Duration(${averaged.durationMs})`
        ).to.equal(Math.round(averaged.subsampledKhz * averaged.durationMs));
        expect(
            averaged.samples.length,
            `Averaged Data sample count should equal ${expectedPerSweep}`
        ).to.equal(expectedPerSweep);

        expect(trace, 'Trace Data channel should exist').to.exist;
        expect(
            trace.samples.length,
            `Combined Trace Data sample count should equal Subsampled(${trace.subsampledKhz}) * Total Duration(${trace.durationMs})`
        ).to.equal(Math.round(trace.subsampledKhz * trace.durationMs));
        expect(
            trace.samples.length,
            `Combined 2-sweep Trace Data sample count should equal 2 * Subsampled * Sweep Duration (${expectedPerSweep * 2})`
        ).to.equal(expectedPerSweep * 2);

        const commaDecimalNatus = `
; Viking v.22.4 - © 2020 Natus
[1 - Patient Details]
Patient ID=TEST-COUNT-2
First Name=Comma Decimal Count Test
Gender=Male

[1.1.1 - Test Details]
Test=Needle EMG

[1.1.1.1.2 - Sweep  Data]
Channel Number=1

[1.1.1.1.2.1 - Trace Data]
Sweep  Data(mV)<${expectedPerSweep}>=${commaDecimalSweep}
Sampling Frequency(kHz)=48,000000
Subsampled(kHz)=19,200000
Sweep Duration(ms)=${sweepDurationMs}
`;
        const parsedComma = native.parseNatusText(commaDecimalNatus, 'count_check_comma.txt');
        const commaTrace = parsedComma.channels.find(c => c.dataType === 'Trace Data');

        expect(commaTrace, 'Comma-decimal Trace Data channel should exist').to.exist;
        expect(
            commaTrace.samples.length,
            `Comma-decimal Trace Data sample count should equal Subsampled(${commaTrace.subsampledKhz}) * Sweep Duration(${sweepDurationMs})`
        ).to.equal(Math.round(commaTrace.subsampledKhz * sweepDurationMs));
    });

    it('throws when Trace Data or Store Data sample count does not equal Subsampled * Sweep Duration', () => {
        const mismatchedTrace = `
; Viking v.22.4 - © 2020 Natus
[1 - Patient Details]
Patient ID=TEST-MISMATCH-1
First Name=Mismatch Test
Gender=Female

[1.1.1 - Test Details]
Test=Needle EMG

[1.1.1.1.2 - Sweep  Data]
Channel Number=1

[1.1.1.1.2.1 - Trace Data]
One ADC unit (µV)=0.305344
Sweep  Data<1920>=1,2,3,4,5
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=19.200000
Sweep Duration(ms)=100
`;
        expect(
            () => native.parseNatusText(mismatchedTrace, 'mismatch_trace.txt'),
            'Trace Data with 5 samples when Subsampled(19.2) * Sweep Duration(100) = 1920 must throw'
        ).to.throw(/Sample count mismatch in Trace Data: read 5 samples, expected 1920/);

        const mismatchedStore = `
; Viking v.22.4 - © 2020 Natus
[1 - Patient Details]
Patient ID=TEST-MISMATCH-2
First Name=Mismatch Store Test
Gender=Male

[1.1.1 - Test Details]
Test=Needle EMG

[1.1.1.1.1 - Store Data]
Channel Number=1
One ADC unit (µV)=0.006107
Averaged Data<1920>=10,20,30
Sampling Frequency(kHz)=48.000000
Subsampled(kHz)=19.200000
Sweep Duration(ms)=100
`;
        expect(
            () => native.parseNatusText(mismatchedStore, 'mismatch_store.txt'),
            'Store Data with 3 samples when Subsampled(19.2) * Sweep Duration(100) = 1920 must throw'
        ).to.throw(/Sample count mismatch in Store Data: read 3 samples, expected 1920/);
    });

    it('SIMD extension matches original parser output and supports async multithreaded batch import', async function () {
        this.timeout(15000);
        expect(native.calculateCRC32Simd('hello world'), 'SIMD Slicing-by-8 CRC32 must match standard CRC32')
            .to.equal(native.calculateCRC32('hello world'));

        const subsampledKhz = 19.2;
        const sweepDurationMs = 100;
        const expectedPerSweep = Math.round(subsampledKhz * sweepDurationMs);
        const rawSweep = Array.from({ length: expectedPerSweep }, (_, i) => (i % 100) - 50).join(',');
        const commaSweep = Array.from(
            { length: expectedPerSweep },
            (_, i) => (((i % 80) - 40) / 100).toFixed(2).replace('.', ',')
        ).join(',');

        const tempDir = join(tmpdir(), `biosignal_simd_batch_${Date.now()}_Xử_lý`);
        mkdirSync(tempDir, { recursive: true });
        try {
            const files = [];
            for (let i = 0; i < 6; i++) {
                const useComma = i % 2 === 1;
                const content = `; Viking v.22.4 - © 2020 Natus
[1 - Patient Details]
Patient ID=SIMD-${i}
First Name=Simd User ${i}
Gender=${i % 2 === 0 ? 'Male' : 'Female'}

[1.1.1 - Test Details]
Test=Needle EMG

[1.1.1.1.2 - Sweep  Data]
Channel Number=1

[1.1.1.1.2.1 - Trace Data]
${useComma ? `Sweep  Data(mV)<${expectedPerSweep}>=${commaSweep}` : `One ADC unit (µV)=0.305344\nSweep  Data<${expectedPerSweep}>=${rawSweep}`}
Sampling Frequency(kHz)=${useComma ? '48,000000' : '48.000000'}
Subsampled(kHz)=${useComma ? '19,200000' : '19.200000'}
Sweep Duration(ms)=${sweepDurationMs}

[1.1.1.1.5.1.1 - LivePlay Data]
Channel Number=1
LivePlay Data<480>=1,2,3,4,5,6
`;
                const fp = join(tempDir, `simd_test_${i}.txt`);
                writeFileSync(fp, Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(content, 'utf16le')]));
                files.push(fp);
            }

            const batchResults = await native.parseNatusFilesBatchSimdAsync(files, 0, true);
            expect(batchResults, 'Batch SIMD parse should return one entry per file').to.have.lengthOf(files.length);

            for (let i = 0; i < files.length; i++) {
                const orig = native.parseNatusFile(files[i]);
                const simdSingle = native.parseNatusFileSimd(files[i], true);
                const simdBatch = batchResults[i];

                expect(simdBatch.ok, `Batch item ${i} should succeed: ${simdBatch.error}`).to.be.true;
                expect(simdSingle.contentHash, `File ${i}: SIMD CRC32 hash must match original`).to.equal(orig.contentHash);
                expect(simdBatch.result.contentHash, `File ${i}: batch SIMD hash must match original`).to.equal(orig.contentHash);
                expect(simdSingle.metadata, `File ${i}: SIMD metadata must match original`).to.deep.equal(orig.metadata);
                expect(simdSingle.channels.length, `File ${i}: SIMD channel count must match original`).to.equal(orig.channels.length);
                expect(
                    Array.from(simdSingle.channels[0].samples),
                    `File ${i}: SIMD samples must match original exactly`
                ).to.deep.equal(Array.from(orig.channels[0].samples));
                expect(
                    Buffer.isBuffer(simdBatch.result.channels[0].samplesFloat32Buffer),
                    `File ${i}: batch SIMD channel must emit samplesFloat32Buffer Buffer`
                ).to.be.true;
                expect(
                    simdBatch.result.channels[0].samplesFloat32Buffer.equals(simdSingle.channels[0].samplesFloat32Buffer),
                    `File ${i}: batch SIMD samplesFloat32Buffer must match single-threaded SIMD byte-for-byte`
                ).to.be.true;
                expect(
                    simdBatch.result.channels[0].rawSamplesJson,
                    `File ${i}: unnecessary rawSamplesJson should no longer be emitted`
                ).to.be.undefined;
            }
        } finally {
            rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('migrates SQLite v123 JSON TEXT channels to v124 Float32 BLOB without data loss and supports native buildSignalPoints', () => {
        const tempDir = join(tmpdir(), `biosignal_mig124_${Date.now()}`);
        const dbPath = join(tempDir, 'mig-test.db');
        mkdirSync(tempDir, { recursive: true });

        let db = null;
        try {
            db = new Database(dbPath);
            db.pragma('foreign_keys = ON');
            db.getVersion = () => parseInt(db.pragma('user_version', { simple: true }), 10);
            db.setVersion = (v) => db.pragma(`user_version = ${v}`);
            db.setVersion(123);

            db.exec(`
                CREATE TABLE patients (
                    patient_id TEXT PRIMARY KEY NOT NULL,
                    first_name TEXT,
                    gender TEXT CHECK (gender IN ('M', 'F', 'U'))
                );
                CREATE TABLE sessions (
                    session_id INTEGER PRIMARY KEY NOT NULL,
                    patient_id TEXT NOT NULL,
                    measurement_type TEXT DEFAULT 'UNKNOWN',
                    start_time TEXT NOT NULL,
                    end_time TEXT NOT NULL,
                    status TEXT DEFAULT 'NEW',
                    input_file_name TEXT,
                    content_hash TEXT UNIQUE,
                    updated_at TEXT,
                    exported INTEGER DEFAULT 0,
                    FOREIGN KEY (patient_id) REFERENCES patients(patient_id) ON DELETE CASCADE
                );
                CREATE TABLE channels (
                    channel_id INTEGER PRIMARY KEY NOT NULL,
                    session_id INTEGER NOT NULL,
                    channel_number INTEGER NOT NULL,
                    data_type TEXT,
                    raw_samples_uv TEXT NOT NULL,
                    sampling_frequency_khz REAL,
                    subsampled_khz REAL,
                    duration_ms REAL,
                    double_checked INTEGER DEFAULT 0,
                    FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE CASCADE
                );
                CREATE TABLE labels (
                    label_id INTEGER PRIMARY KEY NOT NULL,
                    name TEXT NOT NULL UNIQUE
                );
                CREATE TABLE annotations (
                    annotation_id INTEGER PRIMARY KEY NOT NULL,
                    channel_id INTEGER NOT NULL,
                    label_id INTEGER NOT NULL,
                    start_time_ms REAL NOT NULL,
                    end_time_ms REAL NOT NULL,
                    note TEXT,
                    needs_revision INTEGER DEFAULT 0,
                    FOREIGN KEY (channel_id) REFERENCES channels(channel_id) ON DELETE CASCADE,
                    FOREIGN KEY (label_id) REFERENCES labels(label_id)
                );
            `);

            const sampleCount = 19200;
            const originalSamples = Array.from({ length: sampleCount }, (_, i) => Number((((i % 400) - 200) * 0.305344).toFixed(6)));
            db.prepare('INSERT INTO patients VALUES (?, ?, ?)').run('P1', 'Alice', 'F');
            db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
                1, 'P1', 'EMG', '08:00', '08:05', 'NEW', 'sample.txt', 'abcd1234', '2026-01-01', 0
            );
            db.prepare('INSERT INTO channels VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
                10, 1, 1, 'Trace Data', JSON.stringify(originalSamples), 48.0, 19.2, 1000.0, 0
            );
            db.prepare('INSERT INTO labels VALUES (?, ?)').run(1, 'Normal');
            db.prepare('INSERT INTO annotations VALUES (?, ?, ?, ?, ?, ?, ?)').run(
                100, 10, 1, 10.5, 55.2, 'keep me', 0
            );

            db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
            const sizeBefore = statSync(dbPath).size;

            migrate123to124(db);

            const sizeAfter = statSync(dbPath).size;
            expect(db.getVersion(), 'DB user_version should be updated to 124 after migration').to.equal(124);

            const migratedCh = db.prepare('SELECT * FROM channels WHERE channel_id = 10').get();
            expect(migratedCh, 'Channel row 10 must be preserved after migration').to.exist;
            expect(Buffer.isBuffer(migratedCh.raw_samples_uv), 'Migrated raw_samples_uv must be a binary Buffer (BLOB)').to.be.true;
            expect(migratedCh.raw_samples_uv.byteLength, 'Float32 BLOB byteLength must equal sampleCount * 4').to.equal(sampleCount * 4);
            expect(sizeAfter, 'SQLite DB size should shrink after migrating JSON TEXT to Float32 BLOB + VACUUM').to.be.lessThan(sizeBefore);

            const decoded = decodeSamplesFromStorage(migratedCh.raw_samples_uv);
            expect(decoded.length, 'Decoded Float32 sample count must match original count').to.equal(sampleCount);
            for (let i = 0; i < 100; i++) {
                expect(decoded[i], `Sample ${i} must match within Float32 precision`).to.be.closeTo(originalSamples[i], 1e-4);
            }

            const preservedAnn = db.prepare('SELECT * FROM annotations WHERE annotation_id = 100').get();
            expect(preservedAnn, 'Existing annotations referencing channel_id must remain intact').to.exist;
            expect(preservedAnn.note, 'Annotation note must be unchanged').to.equal('keep me');

            const points = native.buildSignalPoints(migratedCh.raw_samples_uv, 19200, 1000);
            expect(points.times, 'native.buildSignalPoints must return Float64Array times for Float32 BLOB').to.be.instanceOf(Float64Array);
            expect(points.values, 'native.buildSignalPoints must return Float64Array values for Float32 BLOB').to.be.instanceOf(Float64Array);
            expect(points.length, 'native.buildSignalPoints must accept Float32 BLOB directly').to.equal(sampleCount);
            expect(points.values[0], 'First signal point value must equal negated Float32 sample').to.be.closeTo(-originalSamples[0], 1e-4);

            // Codec round-trip sanity check
            const reencoded = encodeSamplesToFloat32Blob(decoded);
            expect(reencoded.equals(migratedCh.raw_samples_uv), 'Re-encoding decoded Float32Array must produce identical bytes').to.be.true;
        } finally {
            if (db && db.open) db.close();
            rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    });

    it('SIMD buildSignalPoints and generateTimeSeries match scalar reference across all tail lengths and input types', () => {
        const round3Ref = (v) => {
            const r = Math.round(v * 1000) / 1000;
            return r === 0 ? 0 : r;
        };

        const lengths = [1, 2, 3, 4, 5, 7, 15, 1920];
        const freqHz = 19200;
        const dtMs = 1000.0 / freqHz;

        for (const len of lengths) {
            const f64 = new Float64Array(len);
            const f32 = new Float32Array(len);
            for (let i = 0; i < len; i++) {
                const v = ((i % 25) - 12) * 1.375;
                f64[i] = v;
                f32[i] = v;
            }
            const f32Buf = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);

            const ptsF64 = native.buildSignalPoints(f64, freqHz, 0);
            const ptsF32 = native.buildSignalPoints(f32, freqHz, 0);
            const ptsBuf = native.buildSignalPoints(f32Buf, freqHz, 0);

            expect(ptsF64.times, `Float64Array length=${len}: times must be a Float64Array`).to.be.instanceOf(Float64Array);
            expect(ptsF64.values, `Float64Array length=${len}: values must be a Float64Array`).to.be.instanceOf(Float64Array);
            expect(ptsF64.length, `Float64Array length=${len}: buildSignalPoints output length must match input`).to.equal(len);
            expect(ptsF32.length, `Float32Array length=${len}: buildSignalPoints output length must match input`).to.equal(len);
            expect(ptsBuf.length, `Float32 Buffer length=${len}: buildSignalPoints output length must match input`).to.equal(len);

            for (let i = 0; i < len; i++) {
                const expectedTime = round3Ref(i * dtMs);
                const expectedVal64 = -f64[i];
                const expectedVal32 = -f32[i];

                expect(ptsF64.times[i], `Float64Array length=${len} index=${i}: time must equal round3(i * dtMs)`).to.equal(expectedTime);
                expect(ptsF64.values[i], `Float64Array length=${len} index=${i}: value must equal -sample`).to.be.closeTo(expectedVal64, 1e-12);
                expect(ptsF32.times[i], `Float32Array length=${len} index=${i}: time must equal round3(i * dtMs)`).to.equal(expectedTime);
                expect(ptsF32.values[i], `Float32Array length=${len} index=${i}: value must equal -float32Sample`).to.be.closeTo(expectedVal32, 1e-6);
                expect(ptsBuf.times[i], `Float32 Buffer length=${len} index=${i}: time must equal round3(i * dtMs)`).to.equal(expectedTime);
                expect(ptsBuf.values[i], `Float32 Buffer length=${len} index=${i}: value must equal -float32Sample`).to.be.closeTo(expectedVal32, 1e-6);
            }
        }

        // Unaligned byte offset Buffer test (offset by 1 byte inside a padded buffer)
        const padded = Buffer.alloc(1 + 7 * 4);
        const rawF32 = new Float32Array([1.25, -2.5, 0.0, 4.75, -8.125, 16.5, -32.25]);
        Buffer.from(rawF32.buffer).copy(padded, 1);
        const unalignedBuf = padded.subarray(1);
        const unalignedPts = native.buildSignalPoints(unalignedBuf, 1000, 0);
        expect(unalignedPts.length, 'Unaligned Float32 Buffer must produce 7 signal points').to.equal(7);
        for (let i = 0; i < rawF32.length; i++) {
            expect(unalignedPts.times[i], `Unaligned Buffer index=${i}: time must equal ${i} ms`).to.equal(i);
            expect(unalignedPts.values[i], `Unaligned Buffer index=${i}: value must equal -rawF32[${i}]`).to.be.closeTo(-rawF32[i], 1e-6);
        }

        // durationMs fallback when freqHz == 0
        const fallbackPts = native.buildSignalPoints(new Float64Array([10, 20, 30, 40, 50]), 0, 10.0);
        expect(fallbackPts.length, 'durationMs fallback must produce 5 points').to.equal(5);
        expect(Array.from(fallbackPts.times), 'durationMs fallback times should step by 2 ms').to.deep.equal([0, 2, 4, 6, 8]);
        expect(Array.from(fallbackPts.values), 'durationMs fallback values should be negated').to.deep.equal([-10, -20, -30, -40, -50]);

        // Legacy JSON string input
        const jsonPts = native.buildSignalPoints('[1.5, -2.5, 3.5]', 1000, 0);
        expect(jsonPts.length, 'JSON string input must produce 3 points').to.equal(3);
        expect(Array.from(jsonPts.times), 'JSON string input times should be [0, 1, 2]').to.deep.equal([0, 1, 2]);
        expect(Array.from(jsonPts.values), 'JSON string input values should be negated').to.deep.equal([-1.5, 2.5, -3.5]);

        // generateTimeSeries SIMD parity
        const tsZero = native.generateTimeSeries(19.2, 0.0);
        expect(Array.from(tsZero), 'generateTimeSeries(19.2, 0) must return [0]').to.deep.equal([0]);

        const ts100 = native.generateTimeSeries(19.2, 100.0);
        const intervalMs = 1000.0 / (19.2 * 1000.0);
        expect(ts100.length, 'generateTimeSeries(19.2, 100.0) must contain 1921 points (0..100ms inclusive)').to.equal(1921);
        expect(ts100[0], 'generateTimeSeries first point must be 0').to.equal(0);
        expect(ts100[1], 'generateTimeSeries second point must be 0.052').to.equal(0.052);
        expect(ts100[ts100.length - 1], 'generateTimeSeries last point must be 100').to.equal(100);
        for (let i = 0; i < ts100.length; i++) {
            expect(ts100[i], `generateTimeSeries index=${i} must equal round3(i * intervalMs)`).to.equal(round3Ref(i * intervalMs));
        }
    });
});

