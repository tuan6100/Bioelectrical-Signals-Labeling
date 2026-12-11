import { expect } from 'chai';
import { stepLevel, peakToPeak, TIME_PER_DIV_MS } from '../main/ui/hooks/signalScale.js';

describe('signalScale', () => {
    it('steps between levels and stops at the ends', () => {
        expect(stepLevel(TIME_PER_DIV_MS, 10, -1)).to.equal(5);
        expect(stepLevel(TIME_PER_DIV_MS, 10, 1)).to.equal(20);
        expect(stepLevel(TIME_PER_DIV_MS, 4.8, -1)).to.equal(2);
        expect(stepLevel(TIME_PER_DIV_MS, 4.8, 1)).to.equal(5);
        expect(stepLevel(TIME_PER_DIV_MS, 0.5, -1)).to.equal(null);
        expect(stepLevel(TIME_PER_DIV_MS, 2000, 1)).to.equal(null);
    });

    it('computes peak-to-peak inside the range only', () => {
        const samples = [0, 1, 2, 3, 4, 5].map(t => ({ time: t, value: [100, -50, 300, -200, 10, 999][t] }));
        expect(peakToPeak(samples, 1, 3)).to.equal(500);
        expect(peakToPeak(samples, 1.5, 2.5)).to.equal(0);
        expect(peakToPeak(samples, 10, 20)).to.equal(null);
        expect(peakToPeak([], 0, 1)).to.equal(null);
    });
});
