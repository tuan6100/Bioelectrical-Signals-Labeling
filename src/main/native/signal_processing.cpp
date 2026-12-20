#include "signal_processing.hpp"
#include "simd_utils.hpp"
#include <algorithm>
#include <cmath>
#include <cstddef>

namespace biosignal {

double SignalProcessing::findNearestTimePoint(double timeMs, const std::vector<double>& timeSeries) {
    if (timeSeries.empty()) return 0.0;
    if (timeSeries.size() == 1) return round3(timeSeries[0]);

    size_t left = 0;
    size_t right = timeSeries.size() - 1;
    while (left < right) {
        size_t mid = left + (right - left) / 2;
        if (timeSeries[mid] < timeMs) {
            left = mid + 1;
        } else {
            right = mid;
        }
    }

    double result;
    if (left > 0) {
        double distLeft = std::abs(timeSeries[left - 1] - timeMs);
        double distRight = std::abs(timeSeries[left] - timeMs);
        result = (distLeft <= distRight) ? timeSeries[left - 1] : timeSeries[left];
    } else {
        result = timeSeries[left];
    }

    return round3(result);
}

std::vector<double> SignalProcessing::generateTimeSeries(double subsampledKhz, double durationMs) {
    std::vector<double> timeSeries;
    if (subsampledKhz <= 0.0 || durationMs < 0.0) return timeSeries;

    double samplingRateHz = subsampledKhz * 1000.0;
    double intervalMs = 1000.0 / samplingRateHz;
    if (!std::isfinite(intervalMs) || intervalMs <= 0.0) return timeSeries;

    const double limit = durationMs + 1e-9;
    size_t count = static_cast<size_t>(std::floor(limit / intervalMs)) + 1;
    while (count > 0 && static_cast<double>(count - 1) * intervalMs > limit) {
        --count;
    }
    while (static_cast<double>(count) * intervalMs <= limit) {
        ++count;
    }

    timeSeries.resize(count);
    simd::generateLinearRoundedSimd(timeSeries.data(), count, 0.0, intervalMs, 1000.0);
    return timeSeries;
}

double SignalProcessing::computeDtMs(size_t sampleCount, double freqHz, double durationMs) noexcept {
    if (freqHz > 0.0) {
        return 1000.0 / freqHz;
    }
    if (durationMs > 0.0 && sampleCount > 0) {
        return durationMs / static_cast<double>(sampleCount);
    }
    return 1.0;
}

void SignalProcessing::buildSignalSeries(const double* samples,
                                         size_t count,
                                         double freqHz,
                                         double durationMs,
                                         double* outTimes,
                                         double* outValues) noexcept {
    if (count == 0 || !outTimes || !outValues) return;
    const double dtMs = computeDtMs(count, freqHz, durationMs);
    simd::generateLinearRoundedSimd(outTimes, count, 0.0, dtMs, 1000.0);
    if (samples) {
        simd::negateDoublesSimd(samples, outValues, count);
    }
}

std::vector<SignalPoint> SignalProcessing::buildSignalPoints(const std::vector<double>& samples,
                                                            double freqHz,
                                                            double durationMs) {
    std::vector<SignalPoint> points;
    if (samples.empty()) return points;

    static_assert(sizeof(SignalPoint) == 2 * sizeof(double) &&
                  offsetof(SignalPoint, time) == 0 &&
                  offsetof(SignalPoint, value) == sizeof(double),
                  "SignalPoint must be layout-compatible with two contiguous doubles");

    const double dtMs = computeDtMs(samples.size(), freqHz, durationMs);

    points.resize(samples.size());
    simd::buildInterleavedLinearNegatedSimd(
        samples.data(),
        samples.size(),
        0.0,
        dtMs,
        1000.0,
        reinterpret_cast<double*>(points.data()));
    return points;
}

} // namespace biosignal
