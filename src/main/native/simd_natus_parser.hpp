#pragma once

#include "natus_parser.hpp"
#include <string>
#include <string_view>
#include <vector>

namespace biosignal {

class SimdNatusParser final : public NatusParser {
public:
    ~SimdNatusParser() override = default;

    std::string_view name() const noexcept override { return "SimdNatusParser"; }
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
};

} // namespace biosignal
