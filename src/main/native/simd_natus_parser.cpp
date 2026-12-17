#include "simd_natus_parser.hpp"
#include "scalar_natus_parser.hpp"
#include "simd_utils.hpp"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cmath>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <thread>
#include <unordered_map>

namespace biosignal {

namespace {

inline std::string normalizeKey(std::string_view s) {
    std::string res;
    res.reserve(s.size());
    bool inSpace = true;
    for (char c : s) {
        unsigned char uc = static_cast<unsigned char>(c);
        if (uc <= 0x20) {
            if (!inSpace) {
                res.push_back(' ');
                inSpace = true;
            }
        } else {
            res.push_back(static_cast<char>(std::tolower(uc)));
            inSpace = false;
        }
    }
    if (!res.empty() && res.back() == ' ') {
        res.pop_back();
    }
    return res;
}

inline size_t extractDeclaredCount(std::string_view key) noexcept {
    size_t lt = key.rfind('<');
    if (lt == std::string_view::npos) return 0;
    size_t gt = key.find('>', lt + 1);
    if (gt == std::string_view::npos || gt <= lt + 1) return 0;
    size_t count = 0;
    for (size_t i = lt + 1; i < gt; ++i) {
        unsigned char d = static_cast<unsigned char>(key[i] - '0');
        if (d > 9) return 0;
        count = count * 10 + static_cast<size_t>(d);
    }
    return count;
}

enum class SectionKind : uint8_t {
    Other = 0,
    Skip,          // e.g. LivePlay Data (unused, often >50% of file)
    LongTraceData,
    TraceData,
    StoreData
};

struct SectionView {
    std::string_view path;
    std::string_view name;
    SectionKind kind = SectionKind::Other;
    std::vector<std::pair<std::string_view, std::string_view>> kvs;
};

struct RawSweepSimd {
    int channelNumber = 1;
    std::vector<double> samples;
    double samplingFrequencyKhz = 0.0;
    double subsampledKhz = 0.0;
    double durationMs = 0.0;
};

inline double getUnitScaleView(const std::vector<std::pair<std::string_view, std::string_view>>& kvs) {
    for (const auto& [k, v] : kvs) {
        std::string kn = normalizeKey(k);
        if (kn.find("adc unit") != std::string::npos) {
            double val = 1.0;
            if (simd::parseDoubleFast(v, val)) {
                if (kn.find("mv") != std::string::npos) {
                    return val * 1000.0;
                }
                return val;
            }
        }
    }
    return 1.0;
}

inline double deriveScaleView(std::string_view matchedKey,
                              const std::vector<std::pair<std::string_view, std::string_view>>& dataKvs,
                              const std::vector<std::pair<std::string_view, std::string_view>>& parentKvs) {
    std::string keyNorm = normalizeKey(matchedKey);
    if (keyNorm.find("(\xc2\xb5v)") != std::string::npos ||
        keyNorm.find("(\xce\xbcv)") != std::string::npos ||
        keyNorm.find("(uv)") != std::string::npos) {
        return 1.0;
    }
    if (keyNorm.find("(mv)") != std::string::npos) {
        return 1000.0;
    }
    double scale = getUnitScaleView(dataKvs);
    if (scale != 1.0) return scale;
    return getUnitScaleView(parentKvs);
}

inline const std::string_view* findChannelNumberView(
    const std::vector<std::pair<std::string_view, std::string_view>>& kvs) {
    for (const auto& [k, v] : kvs) {
        if (k.size() == 14 && normalizeKey(k) == "channel number") {
            return &v;
        }
    }
    for (const auto& [k, v] : kvs) {
        if (normalizeKey(k) == "channel number") {
            return &v;
        }
    }
    return nullptr;
}

inline void assertSampleCountMatchesDuration(std::string_view sectionName,
                                             size_t sampleCount,
                                             double subsampledKhz,
                                             double sweepDurationMs) {
    if (subsampledKhz <= 0.0 || sweepDurationMs <= 0.0) return;
    size_t expectedCount = static_cast<size_t>(std::llround(subsampledKhz * sweepDurationMs));
    if (expectedCount > 0 && sampleCount != expectedCount) {
        std::ostringstream oss;
        oss << "Sample count mismatch in " << sectionName
            << ": read " << sampleCount << " samples, expected " << expectedCount
            << " (Subsampled=" << subsampledKhz << " kHz * Sweep Duration=" << sweepDurationMs << " ms)";
        throw std::runtime_error(oss.str());
    }
}

inline void applyMetadataIfRelevant(std::string_view key, std::string_view val, NatusMetadata& meta) {
    // Fast length & first-char filter avoids normalizing sample keys or unrelated keys
    if (key.size() < 4 || key.size() > 32) return;
    char c0 = static_cast<char>(std::tolower(static_cast<unsigned char>(key[0])));
    if (c0 != 'p' && c0 != 'f' && c0 != 'g' && c0 != 't' && c0 != 'a') return;

    std::string kn = normalizeKey(key);
    if (kn == "patient id") {
        meta.patientId.assign(val.data(), val.size());
    } else if (kn == "first name") {
        meta.firstName.assign(val.data(), val.size());
    } else if (kn == "gender") {
        meta.gender = (!val.empty() && (val[0] == 'M' || val[0] == 'm')) ? "M" : "F";
    } else if (kn == "test") {
        std::string vUpper;
        vUpper.reserve(val.size());
        for (char c : val) vUpper.push_back(static_cast<char>(std::toupper(static_cast<unsigned char>(c))));
        if (vUpper.find("ECG") != std::string::npos) meta.measurementType = "ECG";
        else if (vUpper.find("EEG") != std::string::npos) meta.measurementType = "EEG";
        else if (vUpper.find("EMG") != std::string::npos) meta.measurementType = "EMG";
        else meta.measurementType = "UNKNOWN";
    } else if (kn == "acquisition start time") {
        meta.startTime.assign(val.data(), val.size());
    } else if (kn == "acquisition end time") {
        meta.endTime.assign(val.data(), val.size());
    }
}

inline SectionKind classifySection(std::string_view name) {
    std::string nn = normalizeKey(name);
    if (nn.find("liveplay data") != std::string::npos) return SectionKind::Skip;
    if (nn.find("longtrace data") != std::string::npos) return SectionKind::LongTraceData;
    if (nn.find("trace data") != std::string::npos) return SectionKind::TraceData;
    if (nn.find("store data") != std::string::npos) return SectionKind::StoreData;
    return SectionKind::Other;
}

} // namespace

bool SimdNatusParser::isNatusSignature(std::string_view text) const noexcept {
    if (text.empty()) return false;
    size_t count = 0;
    size_t pos = 0;
    const size_t n = text.size();
    while (pos < n && count < 5) {
        const char* nl = static_cast<const char*>(std::memchr(text.data() + pos, '\n', n - pos));
        size_t nextPos = nl ? static_cast<size_t>(nl - text.data()) : n;
        std::string lowerLine = normalizeKey(text.substr(pos, nextPos - pos));
        if (lowerLine.find("viking v.") != std::string::npos && lowerLine.find("natus") != std::string::npos) {
            return true;
        }
        pos = nextPos + 1;
        ++count;
    }
    return false;
}

std::string SimdNatusParser::readUtf16leFile(const std::string& filePath) const {
    std::u8string utf8Path;
    utf8Path.reserve(filePath.size());
    for (unsigned char c : filePath) {
        utf8Path.push_back(static_cast<char8_t>(c));
    }
    std::filesystem::path p(utf8Path);
    std::error_code ec;
    if (!std::filesystem::exists(p, ec) || ec) {
        throw std::runtime_error("Cannot open file: " + filePath + " (Reason: File does not exist)");
    }
    if (std::filesystem::is_directory(p, ec) && !ec) {
        throw std::runtime_error("Cannot open file: " + filePath + " (Reason: Path is a directory, not a file)");
    }
    std::ifstream file(p, std::ios::binary | std::ios::ate);
    if (!file.is_open()) {
        const char* errStr = std::strerror(errno);
        std::string reason = errStr ? errStr : "Unknown I/O error";
        throw std::runtime_error("Cannot open file: " + filePath + " (Reason: " + reason + " / Check file permissions or lock status)");
    }
    std::streamsize fileSize = file.tellg();
    if (fileSize < 2) return {};

    std::vector<uint8_t> buffer(static_cast<size_t>(fileSize));
    file.seekg(0, std::ios::beg);
    file.read(reinterpret_cast<char*>(buffer.data()), fileSize);
    std::streamsize bytesRead = file.gcount();
    if (bytesRead < 2) return {};

    return simd::decodeUtf16LeSimd(buffer.data(), static_cast<size_t>(bytesRead));
}

NatusParseResult SimdNatusParser::parseFile(const std::string& filePath, bool preformatJson) const {
    std::string text = readUtf16leFile(filePath);
    return parseText(std::move(text), filePath, preformatJson);
}

NatusParseResult SimdNatusParser::parseText(std::string text, const std::string& /*fileName*/, bool preformatJson) const {
    NatusParseResult result;
    if (text.empty()) return result;

    // 1. Slicing-by-8 CRC32 over exact decoded UTF-8 text (identical to NatusParser)
    uint32_t crc = simd::crc32SlicingBy8(reinterpret_cast<const uint8_t*>(text.data()), text.size());
    result.contentHash = simd::crc32ToHex(crc);
    result.isNatus = isNatusSignature(text);

    // 2. Compact "/\r\n" and "/\n" -> "," in-place (eliminates full-file copy)
    simd::compactLineContinuationsInPlace(text);

    // 3. Zero-copy section & KV scan using string_view slices into `text`
    std::vector<SectionView> sections;
    sections.reserve(256);
    std::unordered_map<std::string_view, size_t> pathToSectionIdx;
    pathToSectionIdx.reserve(256);

    size_t currentSectionIdx = static_cast<size_t>(-1);
    bool skippingCurrentSection = false;

    const char* base = text.data();
    const size_t textLen = text.size();
    size_t lineStart = 0;

    while (lineStart < textLen) {
        const char* nl = static_cast<const char*>(std::memchr(base + lineStart, '\n', textLen - lineStart));
        size_t lineEnd = nl ? static_cast<size_t>(nl - base) : textLen;
        std::string_view line = simd::trimView(std::string_view(base + lineStart, lineEnd - lineStart));
        lineStart = lineEnd + 1;

        if (line.empty() || line[0] == ';') continue;
        if (line.size() >= 3 && line[0] == '.' && line[1] == '.' && line[2] == '.') continue;

        if (line[0] == '[') {
            const char* cb = static_cast<const char*>(std::memchr(line.data(), ']', line.size()));
            if (cb != nullptr) {
                size_t closeBracket = static_cast<size_t>(cb - line.data());
                std::string_view header = line.substr(1, closeBracket - 1);
                const char* dashPtr = static_cast<const char*>(std::memchr(header.data(), '-', header.size()));
                if (dashPtr != nullptr) {
                    size_t dash = static_cast<size_t>(dashPtr - header.data());
                    std::string_view pathStr = simd::trimView(header.substr(0, dash));
                    std::string_view nameStr = simd::trimView(header.substr(dash + 1));
                    SectionKind kind = classifySection(nameStr);

                    skippingCurrentSection = (kind == SectionKind::Skip);
                    if (skippingCurrentSection) {
                        currentSectionIdx = static_cast<size_t>(-1);
                        // Fast-forward to the next section header line "\n[" if any
                        size_t searchPos = lineStart;
                        while (searchPos < textLen) {
                            const char* nextOpen = static_cast<const char*>(
                                std::memchr(base + searchPos, '[', textLen - searchPos));
                            if (!nextOpen) {
                                lineStart = textLen;
                                break;
                            }
                            size_t openIdx = static_cast<size_t>(nextOpen - base);
                            if (openIdx == 0 || base[openIdx - 1] == '\n') {
                                lineStart = openIdx;
                                break;
                            }
                            searchPos = openIdx + 1;
                        }
                        continue;
                    }

                    SectionView sv;
                    sv.path = pathStr;
                    sv.name = nameStr;
                    sv.kind = kind;
                    sv.kvs.reserve(24);
                    currentSectionIdx = sections.size();
                    sections.push_back(std::move(sv));
                    pathToSectionIdx.emplace(pathStr, currentSectionIdx);

                    std::string_view rest = simd::trimView(line.substr(closeBracket + 1));
                    if (!rest.empty()) {
                        const char* eqPtr = static_cast<const char*>(std::memchr(rest.data(), '=', rest.size()));
                        if (eqPtr != nullptr) {
                            size_t eq = static_cast<size_t>(eqPtr - rest.data());
                            std::string_view k = simd::trimView(rest.substr(0, eq));
                            std::string_view v = simd::trimView(rest.substr(eq + 1));
                            sections[currentSectionIdx].kvs.emplace_back(k, v);
                            applyMetadataIfRelevant(k, v, result.metadata);
                        }
                    }
                    continue;
                }
            }
        }

        if (skippingCurrentSection) continue;

        const char* eqPtr = static_cast<const char*>(std::memchr(line.data(), '=', line.size()));
        if (eqPtr != nullptr) {
            size_t eq = static_cast<size_t>(eqPtr - line.data());
            std::string_view k = simd::trimView(line.substr(0, eq));
            std::string_view v = simd::trimView(line.substr(eq + 1));
            if (currentSectionIdx < sections.size()) {
                sections[currentSectionIdx].kvs.emplace_back(k, v);
            }
            applyMetadataIfRelevant(k, v, result.metadata);
        }
    }

    // 4. Extract channels with O(1) parent lookup + SIMD sample parsing
    static const std::vector<std::pair<std::string_view, std::string_view>> emptyKvs;
    std::vector<RawSweepSimd> longTraceSweeps;
    std::vector<RawSweepSimd> traceSweeps;
    int lastChannelNumber = 1;

    for (const auto& sec : sections) {
        const auto* parentKvsPtr = &emptyKvs;
        size_t lastDot = sec.path.rfind('.');
        if (lastDot != std::string_view::npos) {
            auto itParent = pathToSectionIdx.find(sec.path.substr(0, lastDot));
            if (itParent != pathToSectionIdx.end()) {
                parentKvsPtr = &sections[itParent->second].kvs;
            }
        }
        const auto& parentKvs = *parentKvsPtr;

        int channelNumber = lastChannelNumber;
        const std::string_view* chStr = findChannelNumberView(sec.kvs);
        if (!chStr) chStr = findChannelNumberView(parentKvs);
        if (chStr != nullptr) {
            double chVal = 0.0;
            if (simd::parseDoubleFast(*chStr, chVal)) {
                channelNumber = static_cast<int>(chVal);
                lastChannelNumber = channelNumber;
            }
        }

        if (sec.kind == SectionKind::Other) continue;

        if (sec.kind == SectionKind::LongTraceData) {
            std::string_view sampleKey;
            std::string_view sampleVal;
            double subKhz = 0.0;
            double freqKhz = 0.0;
            double durMs = 0.0;

            for (const auto& [k, v] : sec.kvs) {
                std::string kn = normalizeKey(k);
                if (sampleVal.empty() && (kn.find("longtrace data") != std::string::npos || kn.find("sweep data") != std::string::npos)) {
                    sampleKey = k;
                    sampleVal = v;
                } else if (kn.find("subsampled(khz)") != std::string::npos) {
                    simd::parseDoubleFast(v, subKhz);
                } else if (kn.find("sampling frequency(khz)") != std::string::npos) {
                    simd::parseDoubleFast(v, freqKhz);
                } else if (kn.find("sweep duration(ms)") != std::string::npos) {
                    simd::parseDoubleFast(v, durMs);
                }
            }

            if (!sampleVal.empty()) {
                double scale = deriveScaleView(sampleKey, sec.kvs, parentKvs);
                size_t expectedCount = extractDeclaredCount(sampleKey);
                std::vector<double> samples = simd::parseSamplesSimd(sampleVal, scale, expectedCount);
                if (!samples.empty()) {
                    if (subKhz <= 0.0) subKhz = freqKhz > 0.0 ? freqKhz : 19.2;
                    if (freqKhz <= 0.0) freqKhz = subKhz;
                    if (durMs <= 0.0 && subKhz > 0.0) durMs = static_cast<double>(samples.size()) / subKhz;
                    longTraceSweeps.push_back(RawSweepSimd{channelNumber, std::move(samples), freqKhz, subKhz, durMs});
                }
            }
        } else if (sec.kind == SectionKind::TraceData) {
            std::string_view sampleKey;
            std::string_view sampleVal;
            double subKhz = 0.0;
            double freqKhz = 0.0;
            double durMs = 0.0;

            for (const auto& [k, v] : sec.kvs) {
                std::string kn = normalizeKey(k);
                if (sampleVal.empty() && kn.find("sweep data") != std::string::npos) {
                    sampleKey = k;
                    sampleVal = v;
                } else if (kn.find("subsampled(khz)") != std::string::npos) {
                    simd::parseDoubleFast(v, subKhz);
                } else if (kn.find("sampling frequency(khz)") != std::string::npos) {
                    simd::parseDoubleFast(v, freqKhz);
                } else if (kn.find("sweep duration(ms)") != std::string::npos) {
                    simd::parseDoubleFast(v, durMs);
                }
            }

            if (!sampleVal.empty()) {
                double scale = deriveScaleView(sampleKey, sec.kvs, parentKvs);
                size_t expectedCount = extractDeclaredCount(sampleKey);
                std::vector<double> samples = simd::parseSamplesSimd(sampleVal, scale, expectedCount);
                if (!samples.empty()) {
                    if (subKhz <= 0.0) subKhz = freqKhz > 0.0 ? freqKhz : 19.2;
                    if (freqKhz <= 0.0) freqKhz = subKhz;
                    assertSampleCountMatchesDuration(sec.name, samples.size(), subKhz, durMs);
                    if (durMs <= 0.0 && subKhz > 0.0) durMs = static_cast<double>(samples.size()) / subKhz;
                    traceSweeps.push_back(RawSweepSimd{channelNumber, std::move(samples), freqKhz, subKhz, durMs});
                }
            }
        } else if (sec.kind == SectionKind::StoreData) {
            std::string_view sampleKey;
            std::string_view sampleVal;
            double subKhz = 0.0;
            double freqKhz = 0.0;
            double durMs = 0.0;

            for (const auto& [k, v] : sec.kvs) {
                std::string kn = normalizeKey(k);
                if (sampleVal.empty() && kn.find("averaged data") != std::string::npos) {
                    sampleKey = k;
                    sampleVal = v;
                } else if (kn.find("subsampled(khz)") != std::string::npos) {
                    simd::parseDoubleFast(v, subKhz);
                } else if (kn.find("sampling frequency(khz)") != std::string::npos) {
                    simd::parseDoubleFast(v, freqKhz);
                } else if (kn.find("sweep duration(ms)") != std::string::npos) {
                    simd::parseDoubleFast(v, durMs);
                }
            }

            if (!sampleVal.empty()) {
                double scale = deriveScaleView(sampleKey, sec.kvs, parentKvs);
                size_t expectedCount = extractDeclaredCount(sampleKey);
                std::vector<double> samples = simd::parseSamplesSimd(sampleVal, scale, expectedCount);
                if (!samples.empty()) {
                    if (subKhz <= 0.0 && freqKhz > 0.0) subKhz = freqKhz;
                    if (freqKhz <= 0.0 && subKhz > 0.0) freqKhz = subKhz;
                    assertSampleCountMatchesDuration(sec.name, samples.size(), subKhz, durMs);
                    if (durMs <= 0.0 && subKhz > 0.0) durMs = static_cast<double>(samples.size()) / subKhz;

                    ChannelData ch;
                    ch.channelNumber = channelNumber;
                    ch.dataType = "Averaged Data";
                    ch.samplingFrequencyKhz = freqKhz;
                    ch.subsampledKhz = subKhz;
                    ch.durationMs = durMs;
                    ch.samples = std::move(samples);
                    if (preformatJson) {
                        ch.rawSamplesJson = simd::formatSamplesJsonFast(ch.samples);
                    }
                    result.channels.push_back(std::move(ch));
                }
            }
        }
    }

    auto appendGrouped = [&](std::vector<RawSweepSimd>& sweeps, const char* dataType) {
        if (sweeps.empty()) return;
        std::map<int, std::vector<RawSweepSimd>> grouped;
        for (auto& s : sweeps) {
            grouped[s.channelNumber].push_back(std::move(s));
        }
        for (auto& [chNum, list] : grouped) {
            ChannelData ch;
            ch.channelNumber = chNum;
            ch.dataType = dataType;
            ch.subsampledKhz = list[0].subsampledKhz;
            ch.samplingFrequencyKhz = list[0].samplingFrequencyKhz;

            size_t totalSamples = 0;
            for (const auto& item : list) totalSamples += item.samples.size();
            ch.samples.reserve(totalSamples);
            for (auto& item : list) {
                ch.samples.insert(ch.samples.end(), item.samples.begin(), item.samples.end());
            }

            double subKhz = ch.subsampledKhz > 0.0 ? ch.subsampledKhz : 19.2;
            ch.durationMs = static_cast<double>(ch.samples.size()) / subKhz;
            if (preformatJson) {
                ch.rawSamplesJson = simd::formatSamplesJsonFast(ch.samples);
            }
            result.channels.push_back(std::move(ch));
        }
    };

    appendGrouped(longTraceSweeps, "LongTrace Data");
    appendGrouped(traceSweeps, "Trace Data");
    return result;
}

std::vector<BatchParseItem> SimdNatusParser::parseFilesParallel(const std::vector<std::string>& filePaths,
                                                                size_t maxThreads,
                                                                bool preformatJson) const {
    const size_t total = filePaths.size();
    std::vector<BatchParseItem> results(total);
    if (total == 0) return results;

    size_t hw = std::thread::hardware_concurrency();
    if (hw == 0) hw = 4;
    size_t workerCount = (maxThreads > 0) ? std::min(maxThreads, total) : std::min(hw, total);
    workerCount = std::max<size_t>(1, workerCount);

    if (workerCount == 1) {
        for (size_t i = 0; i < total; ++i) {
            results[i].filePath = filePaths[i];
            try {
                results[i].result = parseFile(filePaths[i], preformatJson);
                results[i].ok = true;
            } catch (const std::exception& e) {
                results[i].ok = false;
                results[i].error = e.what();
            } catch (...) {
                results[i].ok = false;
                results[i].error = "Unknown native error";
            }
        }
        return results;
    }

    std::atomic<size_t> nextIndex{0};
    std::vector<std::thread> workers;
    workers.reserve(workerCount);

    for (size_t t = 0; t < workerCount; ++t) {
        workers.emplace_back([&]() {
            while (true) {
                size_t idx = nextIndex.fetch_add(1, std::memory_order_relaxed);
                if (idx >= total) break;
                results[idx].filePath = filePaths[idx];
                try {
                    results[idx].result = parseFile(filePaths[idx], preformatJson);
                    results[idx].ok = true;
                } catch (const std::exception& e) {
                    results[idx].ok = false;
                    results[idx].error = e.what();
                } catch (...) {
                    results[idx].ok = false;
                    results[idx].error = "Unknown native error";
                }
            }
        });
    }

    for (auto& w : workers) {
        if (w.joinable()) w.join();
    }
    return results;
}

std::unique_ptr<NatusParser> createNatusParser(ParserBackend backend) {
    switch (backend) {
        case ParserBackend::Simd:
            return std::make_unique<SimdNatusParser>();
        case ParserBackend::Scalar:
        default:
            return std::make_unique<ScalarNatusParser>();
    }
}

} // namespace biosignal
