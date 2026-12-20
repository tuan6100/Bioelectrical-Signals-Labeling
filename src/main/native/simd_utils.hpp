#pragma once

#include <algorithm>
#include <array>
#include <bit>
#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>

#if defined(_MSC_VER) && (defined(_M_X64) || defined(_M_IX86))
#include <immintrin.h>
#include <intrin.h>
#define BIOSIGNAL_X86_SIMD 1
#define BIOSIGNAL_AVX2_TARGET
#elif (defined(__x86_64__) || defined(__i386__)) &&                            \
    (defined(__GNUC__) || defined(__clang__))
#include <immintrin.h>
#define BIOSIGNAL_X86_SIMD 1
#define BIOSIGNAL_AVX2_TARGET __attribute__((target("avx2")))
#else
#define BIOSIGNAL_X86_SIMD 0
#define BIOSIGNAL_AVX2_TARGET
#endif

namespace biosignal::simd {

inline bool hasAvx2() noexcept {
  static const bool supported = []() noexcept -> bool {
#if defined(_MSC_VER) && (defined(_M_X64) || defined(_M_IX86))
    int regs[4] = {0, 0, 0, 0};
    __cpuid(regs, 0);
    if (regs[0] < 7)
      return false;
    __cpuid(regs, 1);
    const bool osxsave = (regs[2] & (1 << 27)) != 0;
    const bool avx = (regs[2] & (1 << 28)) != 0;
    if (!osxsave || !avx)
      return false;
    const unsigned long long xcr0 = _xgetbv(0);
    if ((xcr0 & 0x6) != 0x6)
      return false;
    __cpuidex(regs, 7, 0);
    return (regs[1] & (1 << 5)) != 0;
#elif (defined(__x86_64__) || defined(__i386__)) &&                            \
    (defined(__GNUC__) || defined(__clang__))
    return __builtin_cpu_supports("avx2");
#else
    return false;
#endif
  }();
  return supported;
}

namespace detail {

// Largest IEEE-754 double strictly less than 0.5 (std::nextafter(0.5, 0.0)).
// Ensures trunc(x + copysign(HALF_MINUS_ULP, x)) matches std::round(x)
// bit-for-bit, including at x = 0.5 - 1 ULP and odd integers in [2^51, 2^52).
inline constexpr double HALF_MINUS_ULP = 0x1.fffffffffffffp-2;

// Safe upper magnitude bound for scaled values before exact integer rounding in
// binary64.
inline constexpr double SAFE_ROUND_SCALED_LIMIT = 4503599627370496.0; // 2^52

constexpr std::array<std::array<uint32_t, 256>, 8>
generateCrcTables() noexcept {
  std::array<std::array<uint32_t, 256>, 8> t{};
  for (uint32_t i = 0; i < 256; ++i) {
    uint32_t c = i;
    for (int k = 0; k < 8; ++k) {
      c = (c & 1u) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
    }
    t[0][i] = c;
  }
  for (size_t s = 1; s < 8; ++s) {
    for (uint32_t i = 0; i < 256; ++i) {
      t[s][i] = (t[s - 1][i] >> 8) ^ t[0][t[s - 1][i] & 0xFFu];
    }
  }
  return t;
}

inline constexpr auto CRC_TABLES = generateCrcTables();

inline double roundToFactorScalar(double val, double roundFactor) noexcept {
  if (!std::isfinite(val))
    return 0.0;
  double r = std::round(val * roundFactor) / roundFactor;
  return r == 0.0 ? 0.0 : r;
}

inline double roundToFactorBoundedScalar(double val, double roundFactor,
                                         double rangeLimit) noexcept {
  if (!std::isfinite(val))
    return 0.0;
  double r = std::abs(val) < rangeLimit
                 ? (std::round(val * roundFactor) / roundFactor)
                 : val;
  return r == 0.0 ? 0.0 : r;
}

inline uint32_t ctz32(uint32_t mask) noexcept {
#if defined(_MSC_VER)
  unsigned long idx = 0;
  _BitScanForward(&idx, mask);
  return static_cast<uint32_t>(idx);
#else
  return static_cast<uint32_t>(__builtin_ctz(mask));
#endif
}

#if BIOSIGNAL_X86_SIMD

BIOSIGNAL_AVX2_TARGET
inline __m256d roundToFactorFastAvx2(__m256d v, __m256d vFactor,
                                     __m256d vHalfMinusUlp, __m256d vSignMask,
                                     __m256d vZero) noexcept {
  __m256d scaled = _mm256_mul_pd(v, vFactor);
  __m256d signBits = _mm256_and_pd(scaled, vSignMask);
  __m256d half = _mm256_or_pd(vHalfMinusUlp, signBits);
  __m256d rounded = _mm256_round_pd(_mm256_add_pd(scaled, half),
                                    _MM_FROUND_TO_ZERO | _MM_FROUND_NO_EXC);
  __m256d out = _mm256_div_pd(rounded, vFactor);
  __m256d isZero = _mm256_cmp_pd(out, vZero, _CMP_EQ_OQ);
  return _mm256_blendv_pd(out, vZero, isZero);
}

BIOSIGNAL_AVX2_TARGET
inline void scaleAndRoundAvx2(double *data, size_t n, double scale,
                              double roundFactor, double rangeLimit) noexcept {
  const __m256d vScale = _mm256_set1_pd(scale);
  const __m256d vFactor = _mm256_set1_pd(roundFactor);
  const __m256d vLimit = _mm256_set1_pd(rangeLimit);
  const __m256d vHalf = _mm256_set1_pd(HALF_MINUS_ULP);
  const __m256d vSignMask = _mm256_set1_pd(-0.0);
  const __m256d vZero = _mm256_setzero_pd();

  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m256d v = _mm256_mul_pd(_mm256_loadu_pd(data + i), vScale);
    __m256d absV = _mm256_andnot_pd(vSignMask, v);
    __m256d inRange = _mm256_cmp_pd(absV, vLimit, _CMP_LT_OQ);
    if (_mm256_movemask_pd(inRange) == 0xF) {
      __m256d out = roundToFactorFastAvx2(v, vFactor, vHalf, vSignMask, vZero);
      _mm256_storeu_pd(data + i, out);
    } else {
      for (size_t k = 0; k < 4; ++k) {
        data[i + k] = roundToFactorBoundedScalar(data[i + k] * scale,
                                                 roundFactor, rangeLimit);
      }
    }
  }
  for (; i < n; ++i) {
    data[i] =
        roundToFactorBoundedScalar(data[i] * scale, roundFactor, rangeLimit);
  }
}

BIOSIGNAL_AVX2_TARGET
inline void roundToFactorAvx2(double *data, size_t n,
                              double roundFactor) noexcept {
  const double safeLimit = SAFE_ROUND_SCALED_LIMIT / roundFactor;
  const __m256d vFactor = _mm256_set1_pd(roundFactor);
  const __m256d vLimit = _mm256_set1_pd(safeLimit);
  const __m256d vHalf = _mm256_set1_pd(HALF_MINUS_ULP);
  const __m256d vSignMask = _mm256_set1_pd(-0.0);
  const __m256d vZero = _mm256_setzero_pd();

  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m256d v = _mm256_loadu_pd(data + i);
    __m256d absV = _mm256_andnot_pd(vSignMask, v);
    __m256d inRange = _mm256_cmp_pd(absV, vLimit, _CMP_LT_OQ);
    if (_mm256_movemask_pd(inRange) == 0xF) {
      _mm256_storeu_pd(
          data + i, roundToFactorFastAvx2(v, vFactor, vHalf, vSignMask, vZero));
    } else {
      for (size_t k = 0; k < 4; ++k) {
        data[i + k] = roundToFactorScalar(data[i + k], roundFactor);
      }
    }
  }
  for (; i < n; ++i) {
    data[i] = roundToFactorScalar(data[i], roundFactor);
  }
}

BIOSIGNAL_AVX2_TARGET
inline void negateDoublesAvx2(const double *src, double *dst,
                              size_t n) noexcept {
  const __m256d vSignMask = _mm256_set1_pd(-0.0);
  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m256d v = _mm256_loadu_pd(src + i);
    _mm256_storeu_pd(dst + i, _mm256_xor_pd(v, vSignMask));
  }
  for (; i < n; ++i) {
    dst[i] = -src[i];
  }
}

inline void negateDoublesSse2(const double *src, double *dst,
                              size_t n) noexcept {
  const __m128d vSignMask = _mm_set1_pd(-0.0);
  size_t i = 0;
  for (; i + 2 <= n; i += 2) {
    __m128d v = _mm_loadu_pd(src + i);
    _mm_storeu_pd(dst + i, _mm_xor_pd(v, vSignMask));
  }
  for (; i < n; ++i) {
    dst[i] = -src[i];
  }
}

BIOSIGNAL_AVX2_TARGET
inline void scaleDoublesAvx2(const double *src, double *dst, size_t n,
                             double scale) noexcept {
  const __m256d vScale = _mm256_set1_pd(scale);
  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m256d v = _mm256_loadu_pd(src + i);
    _mm256_storeu_pd(dst + i, _mm256_mul_pd(v, vScale));
  }
  for (; i < n; ++i) {
    dst[i] = src[i] * scale;
  }
}

inline void scaleDoublesSse2(const double *src, double *dst, size_t n,
                             double scale) noexcept {
  const __m128d vScale = _mm_set1_pd(scale);
  size_t i = 0;
  for (; i + 2 <= n; i += 2) {
    __m128d v = _mm_loadu_pd(src + i);
    _mm_storeu_pd(dst + i, _mm_mul_pd(v, vScale));
  }
  for (; i < n; ++i) {
    dst[i] = src[i] * scale;
  }
}

BIOSIGNAL_AVX2_TARGET
inline void convertDoublesToFloat32Avx2(const double *src, float *dst,
                                        size_t n) noexcept {
  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m256d vd = _mm256_loadu_pd(src + i);
    __m128 vf = _mm256_cvtpd_ps(vd);
    _mm_storeu_ps(dst + i, vf);
  }
  for (; i < n; ++i) {
    dst[i] = static_cast<float>(std::isfinite(src[i]) ? src[i] : 0.0);
  }
}

inline void convertDoublesToFloat32Sse2(const double *src, float *dst,
                                        size_t n) noexcept {
  size_t i = 0;
  for (; i + 2 <= n; i += 2) {
    __m128d vd = _mm_loadu_pd(src + i);
    __m128 vf = _mm_cvtpd_ps(vd);
    _mm_storel_pi(reinterpret_cast<__m64 *>(dst + i), vf);
  }
  for (; i < n; ++i) {
    dst[i] = static_cast<float>(std::isfinite(src[i]) ? src[i] : 0.0);
  }
}

BIOSIGNAL_AVX2_TARGET
inline void convertFloat32ToDoublesAvx2(const float *src, double *dst,
                                        size_t n) noexcept {
  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m128 vf = _mm_loadu_ps(src + i);
    __m256d vd = _mm256_cvtps_pd(vf);
    _mm256_storeu_pd(dst + i, vd);
  }
  for (; i < n; ++i) {
    dst[i] = static_cast<double>(src[i]);
  }
}

inline void convertFloat32ToDoublesSse2(const float *src, double *dst,
                                        size_t n) noexcept {
  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m128 vf = _mm_loadu_ps(src + i);
    __m128d vdLo = _mm_cvtps_pd(vf);
    __m128d vdHi = _mm_cvtps_pd(_mm_movehl_ps(vf, vf));
    _mm_storeu_pd(dst + i, vdLo);
    _mm_storeu_pd(dst + i + 2, vdHi);
  }
  for (; i < n; ++i) {
    dst[i] = static_cast<double>(src[i]);
  }
}

BIOSIGNAL_AVX2_TARGET
inline void convertFloat32ToNegatedDoublesAvx2(const float *src, double *dst,
                                               size_t n) noexcept {
  const __m256d vSignMask = _mm256_set1_pd(-0.0);
  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m128 vf = _mm_loadu_ps(src + i);
    __m256d vd = _mm256_cvtps_pd(vf);
    _mm256_storeu_pd(dst + i, _mm256_xor_pd(vd, vSignMask));
  }
  for (; i < n; ++i) {
    dst[i] = -static_cast<double>(src[i]);
  }
}

inline void convertFloat32ToNegatedDoublesSse2(const float *src, double *dst,
                                               size_t n) noexcept {
  const __m128d vSignMask = _mm_set1_pd(-0.0);
  size_t i = 0;
  for (; i + 4 <= n; i += 4) {
    __m128 vf = _mm_loadu_ps(src + i);
    __m128d vdLo = _mm_cvtps_pd(vf);
    __m128d vdHi = _mm_cvtps_pd(_mm_movehl_ps(vf, vf));
    _mm_storeu_pd(dst + i, _mm_xor_pd(vdLo, vSignMask));
    _mm_storeu_pd(dst + i + 2, _mm_xor_pd(vdHi, vSignMask));
  }
  for (; i < n; ++i) {
    dst[i] = -static_cast<double>(src[i]);
  }
}

BIOSIGNAL_AVX2_TARGET
inline void generateLinearRoundedAvx2(double *dst, size_t n, double start,
                                      double step,
                                      double roundFactor) noexcept {
  const __m256d vStart = _mm256_set1_pd(start);
  const __m256d vStep = _mm256_set1_pd(step);
  const __m256d vFactor = _mm256_set1_pd(roundFactor);
  const __m256d vHalf = _mm256_set1_pd(HALF_MINUS_ULP);
  const __m256d vSignMask = _mm256_set1_pd(-0.0);
  const __m256d vZero = _mm256_setzero_pd();
  const __m256d vFour = _mm256_set1_pd(4.0);
  __m256d vIdx = _mm256_set_pd(3.0, 2.0, 1.0, 0.0);

  size_t i = 0;
  if (start == 0.0) {
    for (; i + 4 <= n; i += 4) {
      __m256d t = _mm256_mul_pd(vIdx, vStep);
      _mm256_storeu_pd(
          dst + i, roundToFactorFastAvx2(t, vFactor, vHalf, vSignMask, vZero));
      vIdx = _mm256_add_pd(vIdx, vFour);
    }
  } else {
    for (; i + 4 <= n; i += 4) {
      __m256d t = _mm256_add_pd(vStart, _mm256_mul_pd(vIdx, vStep));
      _mm256_storeu_pd(
          dst + i, roundToFactorFastAvx2(t, vFactor, vHalf, vSignMask, vZero));
      vIdx = _mm256_add_pd(vIdx, vFour);
    }
  }
  for (; i < n; ++i) {
    dst[i] =
        roundToFactorScalar(start + static_cast<double>(i) * step, roundFactor);
  }
}

BIOSIGNAL_AVX2_TARGET
inline void buildInterleavedLinearScaledAvx2(const double *srcValues, size_t n,
                                             double start, double step,
                                             double roundFactor,
                                             double valueScale,
                                             double *outPairs) noexcept {
  const __m256d vStart = _mm256_set1_pd(start);
  const __m256d vStep = _mm256_set1_pd(step);
  const __m256d vFactor = _mm256_set1_pd(roundFactor);
  const __m256d vHalf = _mm256_set1_pd(HALF_MINUS_ULP);
  const __m256d vSignMask = _mm256_set1_pd(-0.0);
  const __m256d vZero = _mm256_setzero_pd();
  const __m256d vFour = _mm256_set1_pd(4.0);
  __m256d vIdx = _mm256_set_pd(3.0, 2.0, 1.0, 0.0);

  size_t i = 0;
  if (valueScale == -1.0 && start == 0.0) {
    // Common hot path: SignalProcessing::buildSignalPoints (start == 0, negated
    // polarity)
    for (; i + 4 <= n; i += 4) {
      __m256d t = roundToFactorFastAvx2(_mm256_mul_pd(vIdx, vStep), vFactor,
                                        vHalf, vSignMask, vZero);
      __m256d v = _mm256_xor_pd(_mm256_loadu_pd(srcValues + i), vSignMask);

      // Interleave t = [t0, t1, t2, t3] and v = [v0, v1, v2, v3] -> [t0, v0,
      // t1, v1], [t2, v2, t3, v3]
      __m256d lo = _mm256_unpacklo_pd(t, v); // [t0, v0 | t2, v2]
      __m256d hi = _mm256_unpackhi_pd(t, v); // [t1, v1 | t3, v3]
      _mm256_storeu_pd(outPairs + 2 * i, _mm256_permute2f128_pd(lo, hi, 0x20));
      _mm256_storeu_pd(outPairs + 2 * i + 4,
                       _mm256_permute2f128_pd(lo, hi, 0x31));

      vIdx = _mm256_add_pd(vIdx, vFour);
    }
  } else {
    const __m256d vValueScale = _mm256_set1_pd(valueScale);
    for (; i + 4 <= n; i += 4) {
      __m256d rawT = (start == 0.0)
                         ? _mm256_mul_pd(vIdx, vStep)
                         : _mm256_add_pd(vStart, _mm256_mul_pd(vIdx, vStep));
      __m256d t = roundToFactorFastAvx2(rawT, vFactor, vHalf, vSignMask, vZero);
      __m256d v =
          (valueScale == -1.0)
              ? _mm256_xor_pd(_mm256_loadu_pd(srcValues + i), vSignMask)
              : _mm256_mul_pd(_mm256_loadu_pd(srcValues + i), vValueScale);

      __m256d lo = _mm256_unpacklo_pd(t, v);
      __m256d hi = _mm256_unpackhi_pd(t, v);
      _mm256_storeu_pd(outPairs + 2 * i, _mm256_permute2f128_pd(lo, hi, 0x20));
      _mm256_storeu_pd(outPairs + 2 * i + 4,
                       _mm256_permute2f128_pd(lo, hi, 0x31));

      vIdx = _mm256_add_pd(vIdx, vFour);
    }
  }

  for (; i < n; ++i) {
    outPairs[2 * i] =
        roundToFactorScalar(start + static_cast<double>(i) * step, roundFactor);
    outPairs[2 * i + 1] =
        (valueScale == -1.0) ? -srcValues[i] : (srcValues[i] * valueScale);
  }
}

BIOSIGNAL_AVX2_TARGET
inline size_t decodeUtf16LeAsciiAvx2(const uint8_t *data, size_t byteLen,
                                     size_t startOffset, std::string &out) {
  const __m256i nonAsciiMask = _mm256_set1_epi16(static_cast<short>(0xFF80));
  size_t i = startOffset;
  while (i + 32 <= byteLen) {
    __m256i chunk =
        _mm256_loadu_si256(reinterpret_cast<const __m256i *>(data + i));
    if (!_mm256_testz_si256(chunk, nonAsciiMask)) {
      break;
    }
    // Pack 16 x uint16_t (< 0x80) into 16 x uint8_t
    __m256i packed = _mm256_packus_epi16(chunk, chunk);
    // Lanes: [0..7, 0..7 | 8..15, 8..15] -> permute qwords [0, 2, 1, 3] =>
    // lower 128 bits are [0..15]
    __m256i ordered = _mm256_permute4x64_epi64(packed, 0xD8);
    size_t oldSize = out.size();
    out.resize(oldSize + 16);
    _mm_storeu_si128(reinterpret_cast<__m128i *>(out.data() + oldSize),
                     _mm256_castsi256_si128(ordered));
    i += 32;
  }
  return i;
}

inline size_t decodeUtf16LeAsciiSse2(const uint8_t *data, size_t byteLen,
                                     size_t startOffset, std::string &out) {
  const __m128i nonAsciiMask = _mm_set1_epi16(static_cast<short>(0xFF80));
  const __m128i zero = _mm_setzero_si128();
  size_t i = startOffset;
  while (i + 16 <= byteLen) {
    __m128i chunk =
        _mm_loadu_si128(reinterpret_cast<const __m128i *>(data + i));
    __m128i masked = _mm_and_si128(chunk, nonAsciiMask);
    if (_mm_movemask_epi8(_mm_cmpeq_epi16(masked, zero)) != 0xFFFF) {
      break;
    }
    __m128i packed = _mm_packus_epi16(chunk, zero);
    size_t oldSize = out.size();
    out.resize(oldSize + 8);
    _mm_storel_epi64(reinterpret_cast<__m128i *>(out.data() + oldSize), packed);
    i += 16;
  }
  return i;
}

BIOSIGNAL_AVX2_TARGET
inline size_t countCharAvx2(const char *data, size_t len,
                            char target) noexcept {
  size_t count = 0;
  size_t i = 0;
  const __m256i needle = _mm256_set1_epi8(target);
  for (; i + 32 <= len; i += 32) {
    __m256i chunk =
        _mm256_loadu_si256(reinterpret_cast<const __m256i *>(data + i));
    uint32_t mask = static_cast<uint32_t>(
        _mm256_movemask_epi8(_mm256_cmpeq_epi8(chunk, needle)));
    count += static_cast<size_t>(std::popcount(mask));
  }
  for (; i < len; ++i) {
    if (data[i] == target)
      ++count;
  }
  return count;
}

inline size_t countCharSse2(const char *data, size_t len,
                            char target) noexcept {
  size_t count = 0;
  size_t i = 0;
  const __m128i needle = _mm_set1_epi8(target);
  for (; i + 16 <= len; i += 16) {
    __m128i chunk =
        _mm_loadu_si128(reinterpret_cast<const __m128i *>(data + i));
    uint32_t mask =
        static_cast<uint32_t>(_mm_movemask_epi8(_mm_cmpeq_epi8(chunk, needle)));
    count += static_cast<size_t>(std::popcount(mask));
  }
  for (; i < len; ++i) {
    if (data[i] == target)
      ++count;
  }
  return count;
}

#endif // BIOSIGNAL_X86_SIMD

inline bool canUseFastLinearRound(size_t n, double start, double step,
                                  double roundFactor) noexcept {
  if (n == 0 || !std::isfinite(start) || !std::isfinite(step) ||
      !std::isfinite(roundFactor) || roundFactor <= 0.0) {
    return false;
  }
  const double endVal = start + static_cast<double>(n - 1) * step;
  if (!std::isfinite(endVal))
    return false;
  const double maxAbs = std::max(std::abs(start), std::abs(endVal));
  return (maxAbs * roundFactor) < (SAFE_ROUND_SCALED_LIMIT * 0.5);
}

} // namespace detail

inline void roundToFactorSimd(double *data, size_t n,
                              double roundFactor) noexcept {
  if (!data || n == 0 || !std::isfinite(roundFactor) || roundFactor <= 0.0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2()) {
    detail::roundToFactorAvx2(data, n, roundFactor);
    return;
  }
#endif
  for (size_t i = 0; i < n; ++i) {
    data[i] = detail::roundToFactorScalar(data[i], roundFactor);
  }
}

inline void scaleAndRoundSimd(double *data, size_t n, double scale,
                              double roundFactor, double rangeLimit) noexcept {
  if (!data || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2() && std::isfinite(roundFactor) && roundFactor > 0.0) {
    detail::scaleAndRoundAvx2(data, n, scale, roundFactor, rangeLimit);
    return;
  }
#endif
  for (size_t i = 0; i < n; ++i) {
    data[i] = detail::roundToFactorBoundedScalar(data[i] * scale, roundFactor,
                                                 rangeLimit);
  }
}

inline void scaleAndRound8Simd(std::vector<double> &samples,
                               double scale) noexcept {
  scaleAndRoundSimd(samples.data(), samples.size(), scale, 1e8, 1e7);
}

inline void negateDoublesSimd(const double *src, double *dst,
                              size_t n) noexcept {
  if (!src || !dst || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2()) {
    detail::negateDoublesAvx2(src, dst, n);
    return;
  }
  detail::negateDoublesSse2(src, dst, n);
#else
  for (size_t i = 0; i < n; ++i) {
    dst[i] = -src[i];
  }
#endif
}

inline void scaleDoublesSimd(const double *src, double *dst, size_t n,
                             double scale) noexcept {
  if (!src || !dst || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2()) {
    detail::scaleDoublesAvx2(src, dst, n, scale);
    return;
  }
  detail::scaleDoublesSse2(src, dst, n, scale);
#else
  for (size_t i = 0; i < n; ++i) {
    dst[i] = src[i] * scale;
  }
#endif
}

// AVX2/SSE2 conversion from double[] to little-endian float32[] for compact
// BLOB DB storage.
inline void convertDoublesToFloat32Simd(const double *src, float *dst,
                                        size_t n) noexcept {
  if (!src || !dst || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2()) {
    detail::convertDoublesToFloat32Avx2(src, dst, n);
    return;
  }
  detail::convertDoublesToFloat32Sse2(src, dst, n);
#else
  for (size_t i = 0; i < n; ++i) {
    dst[i] = static_cast<float>(std::isfinite(src[i]) ? src[i] : 0.0);
  }
#endif
}

// AVX2/SSE2 widening conversion from float32[] to double[].
inline void convertFloat32ToDoublesSimd(const float *src, double *dst,
                                        size_t n) noexcept {
  if (!src || !dst || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2()) {
    detail::convertFloat32ToDoublesAvx2(src, dst, n);
    return;
  }
  detail::convertFloat32ToDoublesSse2(src, dst, n);
#else
  for (size_t i = 0; i < n; ++i) {
    dst[i] = static_cast<double>(src[i]);
  }
#endif
}

// Unaligned byte-buffer widening from packed IEEE-754 little-endian float32
// bytes (e.g. SQLite BLOB) to double[].
inline void convertFloat32BytesToDoublesSimd(const uint8_t *srcBytes,
                                             double *dst,
                                             size_t count) noexcept {
  if (!srcBytes || !dst || count == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  // x86/x64 is little-endian and _mm_loadu_ps handles arbitrary byte alignment
  // safely.
  convertFloat32ToDoublesSimd(reinterpret_cast<const float *>(srcBytes), dst,
                              count);
#else
  for (size_t i = 0; i < count; ++i) {
    float fv = 0.0f;
    std::memcpy(&fv, srcBytes + i * sizeof(float), sizeof(float));
    dst[i] = static_cast<double>(fv);
  }
#endif
}

// Fused single-pass AVX2/SSE2 widening and negation:
// dst[i] = -static_cast<double>(src[i]).
inline void convertFloat32ToNegatedDoublesSimd(const float *src, double *dst,
                                               size_t n) noexcept {
  if (!src || !dst || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2()) {
    detail::convertFloat32ToNegatedDoublesAvx2(src, dst, n);
    return;
  }
  detail::convertFloat32ToNegatedDoublesSse2(src, dst, n);
#else
  for (size_t i = 0; i < n; ++i) {
    dst[i] = -static_cast<double>(src[i]);
  }
#endif
}

// Fused single-pass unaligned byte-buffer widening and negation from packed
// little-endian float32 bytes (e.g. SQLite BLOB) directly to double[].
inline void convertFloat32BytesToNegatedDoublesSimd(const uint8_t *srcBytes,
                                                    double *dst,
                                                    size_t count) noexcept {
  if (!srcBytes || !dst || count == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  convertFloat32ToNegatedDoublesSimd(reinterpret_cast<const float *>(srcBytes),
                                     dst, count);
#else
  for (size_t i = 0; i < count; ++i) {
    float fv = 0.0f;
    std::memcpy(&fv, srcBytes + i * sizeof(float), sizeof(float));
    dst[i] = -static_cast<double>(fv);
  }
#endif
}

inline void generateLinearRoundedSimd(double *dst, size_t n, double start,
                                      double step,
                                      double roundFactor) noexcept {
  if (!dst || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2() && detail::canUseFastLinearRound(n, start, step, roundFactor)) {
    detail::generateLinearRoundedAvx2(dst, n, start, step, roundFactor);
    return;
  }
#endif
  for (size_t i = 0; i < n; ++i) {
    dst[i] = detail::roundToFactorScalar(start + static_cast<double>(i) * step,
                                         roundFactor);
  }
}

inline void buildInterleavedLinearScaledSimd(const double *srcValues, size_t n,
                                             double start, double step,
                                             double roundFactor,
                                             double valueScale,
                                             double *outPairs) noexcept {
  if (!srcValues || !outPairs || n == 0)
    return;
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2() && detail::canUseFastLinearRound(n, start, step, roundFactor)) {
    detail::buildInterleavedLinearScaledAvx2(srcValues, n, start, step,
                                             roundFactor, valueScale, outPairs);
    return;
  }
#endif
  for (size_t i = 0; i < n; ++i) {
    outPairs[2 * i] = detail::roundToFactorScalar(
        start + static_cast<double>(i) * step, roundFactor);
    outPairs[2 * i + 1] =
        (valueScale == -1.0) ? -srcValues[i] : (srcValues[i] * valueScale);
  }
}

inline void buildInterleavedLinearNegatedSimd(const double *srcValues, size_t n,
                                              double start, double step,
                                              double roundFactor,
                                              double *outPairs) noexcept {
  buildInterleavedLinearScaledSimd(srcValues, n, start, step, roundFactor, -1.0,
                                   outPairs);
}

inline uint32_t crc32SlicingBy8(const uint8_t *data, size_t length,
                                uint32_t seed = 0) noexcept {
  uint32_t crc = ~seed;
  size_t i = 0;
  while (i + 8 <= length) {
    uint32_t lo = 0;
    uint32_t hi = 0;
    std::memcpy(&lo, data + i, 4);
    std::memcpy(&hi, data + i + 4, 4);
    crc ^= lo;
    crc = detail::CRC_TABLES[7][crc & 0xFFu] ^
          detail::CRC_TABLES[6][(crc >> 8) & 0xFFu] ^
          detail::CRC_TABLES[5][(crc >> 16) & 0xFFu] ^
          detail::CRC_TABLES[4][(crc >> 24) & 0xFFu] ^
          detail::CRC_TABLES[3][hi & 0xFFu] ^
          detail::CRC_TABLES[2][(hi >> 8) & 0xFFu] ^
          detail::CRC_TABLES[1][(hi >> 16) & 0xFFu] ^
          detail::CRC_TABLES[0][(hi >> 24) & 0xFFu];
    i += 8;
  }
  while (i < length) {
    crc = detail::CRC_TABLES[0][(crc ^ data[i]) & 0xFFu] ^ (crc >> 8);
    ++i;
  }
  return ~crc;
}

inline std::string crc32ToHex(uint32_t crc) {
  static constexpr char HEX[] = "0123456789abcdef";
  std::string out(8, '0');
  for (int i = 7; i >= 0; --i) {
    out[static_cast<size_t>(i)] = HEX[crc & 0xFu];
    crc >>= 4;
  }
  return out;
}

inline std::string decodeUtf16LeSimd(const uint8_t *buffer, size_t byteLen) {
  if (byteLen < 2)
    return {};
  size_t i = (buffer[0] == 0xFF && buffer[1] == 0xFE) ? 2 : 0;
  std::string utf8;
  utf8.reserve(byteLen / 2 + 64);

  const bool useAvx2 = hasAvx2();
  while (i + 1 < byteLen) {
#if BIOSIGNAL_X86_SIMD
    if (useAvx2 && i + 32 <= byteLen) {
      size_t nextI = detail::decodeUtf16LeAsciiAvx2(buffer, byteLen, i, utf8);
      if (nextI != i) {
        i = nextI;
        continue;
      }
    } else if (!useAvx2 && i + 16 <= byteLen) {
      size_t nextI = detail::decodeUtf16LeAsciiSse2(buffer, byteLen, i, utf8);
      if (nextI != i) {
        i = nextI;
        continue;
      }
    }
#endif
    // Scalar decode until next SIMD-friendly ASCII run
    uint16_t codeUnit = static_cast<uint16_t>(buffer[i]) |
                        (static_cast<uint16_t>(buffer[i + 1]) << 8);
    if (codeUnit < 0x80) {
      utf8.push_back(static_cast<char>(codeUnit));
    } else if (codeUnit < 0x800) {
      utf8.push_back(static_cast<char>(0xC0 | (codeUnit >> 6)));
      utf8.push_back(static_cast<char>(0x80 | (codeUnit & 0x3F)));
    } else if (codeUnit >= 0xD800 && codeUnit <= 0xDBFF && i + 3 < byteLen) {
      uint16_t high = codeUnit;
      uint16_t low = static_cast<uint16_t>(buffer[i + 2]) |
                     (static_cast<uint16_t>(buffer[i + 3]) << 8);
      if (low >= 0xDC00 && low <= 0xDFFF) {
        i += 2;
        uint32_t cp =
            0x10000u + ((static_cast<uint32_t>(high - 0xD800u) << 10) |
                        static_cast<uint32_t>(low - 0xDC00u));
        utf8.push_back(static_cast<char>(0xF0 | (cp >> 18)));
        utf8.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
        utf8.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        utf8.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
      }
    } else {
      utf8.push_back(static_cast<char>(0xE0 | (codeUnit >> 12)));
      utf8.push_back(static_cast<char>(0x80 | ((codeUnit >> 6) & 0x3F)));
      utf8.push_back(static_cast<char>(0x80 | (codeUnit & 0x3F)));
    }
    i += 2;
  }
  return utf8;
}

/**
    In-place compaction of "/\n" and "/\r\n" -> ","
 */
inline void compactLineContinuationsInPlace(std::string &text) noexcept {
  const size_t n = text.size();
  char *data = text.data();
  const char *firstSlash = static_cast<const char *>(std::memchr(data, '/', n));
  if (!firstSlash)
    return;

  size_t readPos = static_cast<size_t>(firstSlash - data);
  size_t writePos = readPos;
  while (readPos < n) {
    const char *nextSlash = static_cast<const char *>(
        std::memchr(data + readPos, '/', n - readPos));
    if (!nextSlash) {
      size_t tail = n - readPos;
      if (writePos != readPos && tail > 0) {
        std::memmove(data + writePos, data + readPos, tail);
      }
      writePos += tail;
      break;
    }
    size_t slashIdx = static_cast<size_t>(nextSlash - data);
    size_t chunkLen = slashIdx - readPos;
    if (writePos != readPos && chunkLen > 0) {
      std::memmove(data + writePos, data + readPos, chunkLen);
    }
    writePos += chunkLen;

    if (slashIdx + 1 < n && data[slashIdx + 1] == '\n') {
      data[writePos++] = ',';
      readPos = slashIdx + 2;
    } else if (slashIdx + 2 < n && data[slashIdx + 1] == '\r' &&
               data[slashIdx + 2] == '\n') {
      data[writePos++] = ',';
      readPos = slashIdx + 3;
    } else {
      data[writePos++] = '/';
      readPos = slashIdx + 1;
    }
  }
  text.resize(writePos);
}

inline size_t countCharSimd(std::string_view s, char target) noexcept {
#if BIOSIGNAL_X86_SIMD
  if (hasAvx2()) {
    return detail::countCharAvx2(s.data(), s.size(), target);
  }
  return detail::countCharSse2(s.data(), s.size(), target);
#else
  size_t c = 0;
  for (char ch : s)
    if (ch == target)
      ++c;
  return c;
#endif
}

inline std::string_view trimView(std::string_view s) noexcept {
  size_t start = 0;
  const size_t n = s.size();
  while (start < n && static_cast<unsigned char>(s[start]) <= 0x20)
    ++start;
  size_t end = n;
  while (end > start && static_cast<unsigned char>(s[end - 1]) <= 0x20)
    --end;
  return s.substr(start, end - start);
}

inline bool parseDoubleFast(std::string_view s, double &outVal) noexcept {
  s = trimView(s);
  const size_t n = s.size();
  if (n == 0)
    return false;
  size_t i = 0;
  bool negative = false;
  if (s[i] == '-') {
    negative = true;
    ++i;
  } else if (s[i] == '+') {
    ++i;
  }
  if (i >= n)
    return false;

  // Fast pure-integer path (handles 99%+ of raw ADC Natus samples with integer
  // arithmetic)
  uint64_t intVal = 0;
  bool hasDigits = false;
  size_t digitCount = 0;
  while (i < n) {
    unsigned char d = static_cast<unsigned char>(s[i] - '0');
    if (d > 9)
      break;
    if (digitCount < 18) {
      intVal = intVal * 10u + d;
      ++digitCount;
    } else {
      break;
    }
    hasDigits = true;
    ++i;
  }
  if (i == n && hasDigits) {
    double v = static_cast<double>(intVal);
    outVal = (v == 0.0) ? 0.0 : (negative ? -v : v);
    return true;
  }

  // Continue in double for very long integers, decimals, or scientific notation
  double integerPart = static_cast<double>(intVal);
  while (i < n) {
    unsigned char d = static_cast<unsigned char>(s[i] - '0');
    if (d > 9)
      break;
    integerPart = integerPart * 10.0 + d;
    hasDigits = true;
    ++i;
  }

  double fractionPart = 0.0;
  double divisor = 1.0;
  if (i < n && (s[i] == '.' || s[i] == ',')) {
    ++i;
    while (i < n) {
      unsigned char d = static_cast<unsigned char>(s[i] - '0');
      if (d > 9)
        break;
      fractionPart = fractionPart * 10.0 + d;
      divisor *= 10.0;
      hasDigits = true;
      ++i;
    }
  }
  if (!hasDigits)
    return false;

  double val = integerPart + (fractionPart / divisor);
  if (i < n && (s[i] == 'e' || s[i] == 'E')) {
    ++i;
    bool expNeg = false;
    if (i < n && s[i] == '-') {
      expNeg = true;
      ++i;
    } else if (i < n && s[i] == '+') {
      ++i;
    }
    int exponent = 0;
    while (i < n) {
      unsigned char d = static_cast<unsigned char>(s[i] - '0');
      if (d > 9)
        break;
      exponent = exponent * 10 + static_cast<int>(d);
      ++i;
    }
    if (expNeg)
      val /= std::pow(10.0, exponent);
    else
      val *= std::pow(10.0, exponent);
  }
  outVal = (val == 0.0) ? 0.0 : (negative ? -val : val);
  return true;
}

inline bool parseCombinedDecimalFast(std::string_view intTok,
                                     std::string_view fracTok,
                                     double &outVal) noexcept {
  intTok = trimView(intTok);
  fracTok = trimView(fracTok);
  if (intTok.empty() || fracTok.empty())
    return false;

  size_t i = 0;
  bool negative = false;
  if (intTok[i] == '-') {
    negative = true;
    ++i;
  } else if (intTok[i] == '+') {
    ++i;
  }
  if (i >= intTok.size())
    return false;

  uint64_t intPart = 0;
  for (; i < intTok.size(); ++i) {
    unsigned char d = static_cast<unsigned char>(intTok[i] - '0');
    if (d > 9)
      return false;
    intPart = intPart * 10u + d;
  }

  uint64_t fracPart = 0;
  double divisor = 1.0;
  for (char c : fracTok) {
    unsigned char d = static_cast<unsigned char>(c - '0');
    if (d > 9)
      return false;
    fracPart = fracPart * 10u + d;
    divisor *= 10.0;
  }

  double val =
      static_cast<double>(intPart) + (static_cast<double>(fracPart) / divisor);
  outVal = (val == 0.0) ? 0.0 : (negative ? -val : val);
  return true;
}

inline std::vector<double> parseSamplesSimd(std::string_view raw,
                                            double scale = 1.0,
                                            size_t expectedCount = 0) {
  std::vector<double> samples;
  raw = trimView(raw);
  if (raw.empty())
    return samples;
  if (raw.front() == '[')
    raw.remove_prefix(1);
  while (!raw.empty() && (raw.back() == ']' ||
                          static_cast<unsigned char>(raw.back()) <= 0x20)) {
    raw.remove_suffix(1);
  }
  if (raw.empty())
    return samples;

  const size_t approxTokens = countCharSimd(raw, ',') + 1;
  const char *ptr = raw.data();
  const char *end = ptr + raw.size();

  if (expectedCount > 0 && approxTokens > expectedCount) {
    // Streaming comma-decimal pairing (e.g. "0,02,-0,35,-4,16") without
    // intermediate token vector
    samples.reserve(expectedCount);
    size_t tokensRemaining = approxTokens;
    auto nextToken = [&]() noexcept -> std::string_view {
      if (ptr >= end)
        return {};
      const char *comma = static_cast<const char *>(
          std::memchr(ptr, ',', static_cast<size_t>(end - ptr)));
      std::string_view tok;
      if (comma) {
        tok = std::string_view(ptr, static_cast<size_t>(comma - ptr));
        ptr = comma + 1;
      } else {
        tok = std::string_view(ptr, static_cast<size_t>(end - ptr));
        ptr = end;
      }
      if (tokensRemaining > 0)
        --tokensRemaining;
      return trimView(tok);
    };

    std::string_view cur = nextToken();
    bool hasCur = !cur.empty() || ptr < end;
    while (hasCur) {
      if (cur.empty()) {
        if (ptr >= end)
          break;
        cur = nextToken();
        continue;
      }
      size_t remainingAfterCur = tokensRemaining;
      size_t remainingExpected =
          expectedCount > samples.size() ? (expectedCount - samples.size()) : 0;
      bool paired = false;
      if (remainingAfterCur + 1 > remainingExpected && ptr < end &&
          std::memchr(cur.data(), '.', cur.size()) == nullptr) {
        const char *savedPtr = ptr;
        size_t savedRemaining = tokensRemaining;
        std::string_view nxt = nextToken();
        double val = 0.0;
        if (!nxt.empty() && parseCombinedDecimalFast(cur, nxt, val)) {
          samples.push_back(val);
          paired = true;
        } else {
          ptr = savedPtr;
          tokensRemaining = savedRemaining;
        }
      }
      if (!paired) {
        double val = 0.0;
        if (parseDoubleFast(cur, val)) {
          samples.push_back(val);
        }
      }
      if (ptr >= end)
        break;
      cur = nextToken();
    }
  } else {
    // Fast single-pass scan using SIMD memchr + integer fast path
    samples.reserve(approxTokens);
    while (ptr < end) {
      const char *comma = static_cast<const char *>(
          std::memchr(ptr, ',', static_cast<size_t>(end - ptr)));
      const char *tokEnd = comma ? comma : end;
      std::string_view tok(ptr, static_cast<size_t>(tokEnd - ptr));
      double val = 0.0;
      if (parseDoubleFast(tok, val)) {
        samples.push_back(val);
      }
      ptr = comma ? (comma + 1) : end;
    }
  }

  scaleAndRound8Simd(samples, scale);
  return samples;
}

} // namespace biosignal::simd
