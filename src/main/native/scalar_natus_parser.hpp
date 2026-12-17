#pragma once
#include "natus_parser.hpp"
#include <string>
#include <string_view>
#include <vector>
#include <unordered_map>

namespace biosignal {

struct SectionNode {
    std::string path;
    std::string name;
    std::unordered_map<std::string, std::string> keyValues;
    std::vector<SectionNode> children;
};

class ScalarNatusParser final : public NatusParser {
public:
    ~ScalarNatusParser() override = default;

    std::string_view name() const noexcept override { return "ScalarNatusParser"; }
    bool isNatusSignature(std::string_view text) const noexcept override;
    std::string readUtf16leFile(const std::string& filePath) const override;
    NatusParseResult parseFile(const std::string& filePath,
                               bool preformatJson = false) const override;
    NatusParseResult parseText(std::string text,
                               const std::string& fileName = "",
                               bool preformatJson = false) const override;
    std::vector<BatchParseItem> parseFilesParallel(const std::vector<std::string>& filePaths,
                                                   size_t maxThreads = 0,
                                                   bool preformatJson = true) const override;

private:
    static std::string toLower(std::string_view s);
    static std::string normalizeKey(std::string_view s);
    static size_t extractDeclaredCount(std::string_view key);
    static std::string trim(std::string_view s);
    static std::string formatSamplesJson(const std::vector<double>& samples);
    static double deriveScale(std::string_view matchedKey,
                              const std::unordered_map<std::string, std::string>& dataObj,
                              const std::unordered_map<std::string, std::string>& containerObj);
    static double getUnitScale(const std::unordered_map<std::string, std::string>& obj);
    static void assertSampleCountMatchesDuration(std::string_view sectionName,
                                                 size_t sampleCount,
                                                 double subsampledKhz,
                                                 double sweepDurationMs);
};

} // namespace biosignal
