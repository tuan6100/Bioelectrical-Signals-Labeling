#pragma once
#include "natus_types.hpp"
#include <cstddef>
#include <vector>
#include <cmath>

namespace biosignal {

class SignalProcessing {
public:
    static double findNearestTimePoint(double timeMs, const std::vector<double>& timeSeries);
    static std::vector<double> generateTimeSeries(double subsampledKhz, double durationMs);
    static double computeDtMs(size_t sampleCount, double freqHz, double durationMs) noexcept;
    static void buildSignalSeries(const double* samples,
                                  size_t count,
                                  double freqHz,
                                  double durationMs,
                                  double* outTimes,
                                  double* outValues) noexcept;
    static std::vector<SignalPoint> buildSignalPoints(const std::vector<double>& samples,
                                                      double freqHz,
                                                      double durationMs);
    static double round3(double val) {
        return std::round(val * 1000.0) / 1000.0;
    }
};

} // namespace biosignal
