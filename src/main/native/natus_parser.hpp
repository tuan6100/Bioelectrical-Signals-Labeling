#pragma once

#include "natus_types.hpp"
#include <cstddef>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace biosignal {

enum class ParserBackend {
    Scalar,
    Simd
};

// Pure abstract interface for Natus biosignal file/text parsers.
class NatusParser {
public:
    virtual ~NatusParser() = default;

    virtual std::string_view name() const noexcept = 0;
    virtual bool isNatusSignature(std::string_view text) const noexcept = 0;
    virtual std::string readUtf16leFile(const std::string& filePath) const = 0;
    virtual NatusParseResult parseFile(const std::string& filePath,
                                       bool preformatJson = false) const = 0;
    virtual NatusParseResult parseText(std::string text,
                                       const std::string& fileName = "",
                                       bool preformatJson = false) const = 0;
    virtual std::vector<BatchParseItem> parseFilesParallel(const std::vector<std::string>& filePaths,
                                                           size_t maxThreads = 0,
                                                           bool preformatJson = true) const = 0;
};

// Factory for dynamic binding managed by smart pointers.
std::unique_ptr<NatusParser> createNatusParser(ParserBackend backend);

} // namespace biosignal
