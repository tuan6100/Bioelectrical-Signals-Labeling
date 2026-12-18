#pragma once
#include <string_view>
#include <vector>
#include <cmath>
#include <cctype>

namespace biosignal {

class FastNumberParser {
public:
    static double round8(double val) {
        if (!std::isfinite(val)) return 0.0;
        double r = std::abs(val) < 1e7 ? (std::round(val * 1e8) / 1e8) : val;
        return r == 0.0 ? 0.0 : r;
    }

    static bool isAllDigits(std::string_view s) {
        if (s.empty()) return false;
        for (char c : s) {
            if (!std::isdigit(static_cast<unsigned char>(c))) return false;
        }
        return true;
    }

    static std::string_view trimView(std::string_view s) {
        size_t start = 0;
        while (start < s.size() && std::isspace(static_cast<unsigned char>(s[start]))) ++start;
        size_t end = s.size();
        while (end > start && std::isspace(static_cast<unsigned char>(s[end - 1]))) --end;
        return s.substr(start, end - start);
    }

    static bool parseCombinedDecimal(std::string_view intTok, std::string_view fracTok, double& outVal) {
        intTok = trimView(intTok);
        fracTok = trimView(fracTok);
        if (intTok.empty() || !isAllDigits(fracTok)) return false;

        size_t i = 0;
        bool negative = false;
        if (intTok[i] == '-') {
            negative = true;
            ++i;
        } else if (intTok[i] == '+') {
            ++i;
        }
        if (i >= intTok.size()) return false;

        double integerPart = 0.0;
        for (; i < intTok.size(); ++i) {
            if (!std::isdigit(static_cast<unsigned char>(intTok[i]))) return false;
            integerPart = integerPart * 10.0 + (intTok[i] - '0');
        }

        double fractionPart = 0.0;
        double divisor = 1.0;
        for (char c : fracTok) {
            fractionPart = fractionPart * 10.0 + (c - '0');
            divisor *= 10.0;
        }

        double val = integerPart + (fractionPart / divisor);
        outVal = negative ? -val : val;
        if (outVal == 0.0) outVal = 0.0;
        return true;
    }

    static bool parseDouble(std::string_view s, double& outVal) {
        size_t i = 0;
        size_t n = s.size();
        while (i < n && std::isspace(static_cast<unsigned char>(s[i]))) {
            ++i;
        }
        if (i >= n) return false;
        bool negative = false;
        if (s[i] == '-') {
            negative = true;
            ++i;
        } else if (s[i] == '+') {
            ++i;
        }
        if (i >= n) return false;
        double integerPart = 0.0;
        bool hasDigits = false;
        while (i < n && std::isdigit(static_cast<unsigned char>(s[i]))) {
            integerPart = integerPart * 10.0 + (s[i] - '0');
            hasDigits = true;
            ++i;
        }
        double fractionPart = 0.0;
        double divisor = 1.0;
        if (i < n && (s[i] == '.' || s[i] == ',')) {
            ++i;
            while (i < n && std::isdigit(static_cast<unsigned char>(s[i]))) {
                fractionPart = fractionPart * 10.0 + (s[i] - '0');
                divisor *= 10.0;
                hasDigits = true;
                ++i;
            }
        }
        if (!hasDigits) return false;
        double val = integerPart + (fractionPart / divisor);
        if (i < n && (s[i] == 'e' || s[i] == 'E')) {
            ++i;
            bool expNegative = false;
            if (i < n && s[i] == '-') {
                expNegative = true;
                ++i;
            } else if (i < n && s[i] == '+') {
                ++i;
            }
            int exponent = 0;
            while (i < n && std::isdigit(static_cast<unsigned char>(s[i]))) {
                exponent = exponent * 10 + (s[i] - '0');
                ++i;
            }
            if (expNegative) {
                val /= std::pow(10.0, exponent);
            } else {
                val *= std::pow(10.0, exponent);
            }
        }

        outVal = negative ? -val : val;
        return true;
    }

    static std::vector<double> parseSamples(std::string_view raw, double scale = 1.0, size_t expectedCount = 0) {
        std::vector<double> samples;
        if (raw.empty()) return samples;

        size_t start = 0;
        size_t len = raw.size();
        while (start < len && std::isspace(static_cast<unsigned char>(raw[start]))) ++start;
        if (start < len && raw[start] == '[') ++start;
        while (len > start && (std::isspace(static_cast<unsigned char>(raw[len - 1])) || raw[len - 1] == ']')) {
            --len;
        }
        if (start >= len) return samples;

        if (expectedCount > 0) {
            std::vector<std::string_view> tokens;
            tokens.reserve(expectedCount * 2);
            size_t i = start;
            while (i < len) {
                size_t delim = raw.find(',', i);
                if (delim == std::string_view::npos || delim > len) {
                    delim = len;
                }
                std::string_view tok = trimView(raw.substr(i, delim - i));
                if (!tok.empty()) {
                    tokens.push_back(tok);
                }
                i = delim + 1;
            }

            if (tokens.size() > expectedCount) {
                samples.reserve(expectedCount);
                size_t idx = 0;
                while (idx < tokens.size()) {
                    size_t remainingTokens = tokens.size() - idx;
                    size_t remainingExpected = expectedCount > samples.size() ? (expectedCount - samples.size()) : 0;
                    double val = 0.0;
                    if (remainingTokens > remainingExpected &&
                        idx + 1 < tokens.size() &&
                        tokens[idx].find('.') == std::string_view::npos &&
                        parseCombinedDecimal(tokens[idx], tokens[idx + 1], val)) {
                        samples.push_back(round8(val * scale));
                        idx += 2;
                    } else {
                        if (parseDouble(tokens[idx], val)) {
                            samples.push_back(round8(val * scale));
                        }
                        idx += 1;
                    }
                }
                return samples;
            }

            samples.reserve(tokens.size());
            for (const auto& tok : tokens) {
                double val = 0.0;
                if (parseDouble(tok, val)) {
                    samples.push_back(round8(val * scale));
                }
            }
            return samples;
        }

        samples.reserve(raw.size() / 4 + 1);
        size_t i = start;
        while (i < len) {
            size_t delim = raw.find(',', i);
            if (delim == std::string_view::npos || delim > len) {
                delim = len;
            }
            std::string_view token = raw.substr(i, delim - i);
            double val = 0.0;
            if (parseDouble(token, val)) {
                samples.push_back(round8(val * scale));
            }
            i = delim + 1;
        }
        return samples;
    }
};

} // namespace biosignal
