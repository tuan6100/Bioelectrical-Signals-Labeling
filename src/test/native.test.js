import { expect } from 'chai';
import sinon from 'sinon';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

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
});

