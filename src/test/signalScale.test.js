import { expect } from 'chai';
import { stepLevel, peakToPeak, TIME_PER_DIV_MS } from '../main/ui/hooks/signalScale.js';

describe('signalScale', () => {
    it('steps between levels and stops at the ends', () => {
        expect(stepLevel(TIME_PER_DIV_MS, 10, -1), 'Stepping down from 10 ms/div should land on 5').to.equal(5);
        expect(stepLevel(TIME_PER_DIV_MS, 10, 1), 'Stepping up from 10 ms/div should land on 20').to.equal(20);
        expect(stepLevel(TIME_PER_DIV_MS, 4.8, -1), 'Stepping down from intermediate value 4.8 should snap to 2').to.equal(2);
        expect(stepLevel(TIME_PER_DIV_MS, 4.8, 1), 'Stepping up from intermediate value 4.8 should snap to 5').to.equal(5);
        expect(stepLevel(TIME_PER_DIV_MS, 0.5, -1), 'Stepping down below minimum level should return null').to.equal(null);
        expect(stepLevel(TIME_PER_DIV_MS, 2000, 1), 'Stepping up above maximum level should return null').to.equal(null);
    });

    it('computes peak-to-peak inside the range only', () => {
        const samples = [0, 1, 2, 3, 4, 5].map(t => ({ time: t, value: [100, -50, 300, -200, 10, 999][t] }));
        expect(peakToPeak(samples, 1, 3), 'Peak-to-peak in [1, 3] should be 300 - (-200) = 500').to.equal(500);
        expect(peakToPeak(samples, 1.5, 2.5), 'Peak-to-peak for a single sample in [1.5, 2.5] should be 0').to.equal(0);
        expect(peakToPeak(samples, 10, 20), 'Peak-to-peak for an out-of-range window [10, 20] should return null').to.equal(null);
        expect(peakToPeak([], 0, 1), 'Peak-to-peak for an empty sample array should return null').to.equal(null);

        const flatSamples = {
            times: new Float64Array([0, 1, 2, 3, 4, 5]),
            values: new Float64Array([100, -50, 300, -200, 10, 999]),
            length: 6
        };
        expect(peakToPeak(flatSamples, 1, 3), 'Flat Float64Array peak-to-peak in [1, 3] should be 500').to.equal(500);
        expect(peakToPeak(flatSamples, 1.5, 2.5), 'Flat Float64Array peak-to-peak for a single sample in [1.5, 2.5] should be 0').to.equal(0);
        expect(peakToPeak(flatSamples, 10, 20), 'Flat Float64Array peak-to-peak for an out-of-range window should return null').to.equal(null);
        expect(peakToPeak({ times: new Float64Array(0), values: new Float64Array(0), length: 0 }, 0, 1), 'Empty flat Float64Array should return null').to.equal(null);
    });
});
