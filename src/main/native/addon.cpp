#include <napi.h>
#include "crc32.hpp"
#include "signal_processing.hpp"
#include "fast_number_parser.hpp"
#include "natus_parser.hpp"
#include "simd_utils.hpp"
#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstring>
#include <memory>
#include <sstream>

namespace {

// Dynamically bound polymorphic parsers managed via smart pointers.
std::shared_ptr<biosignal::NatusParser> getParser(biosignal::ParserBackend backend) {
    static const std::shared_ptr<biosignal::NatusParser> scalarParser =
        biosignal::createNatusParser(biosignal::ParserBackend::Scalar);
    static const std::shared_ptr<biosignal::NatusParser> simdParser =
        biosignal::createNatusParser(biosignal::ParserBackend::Simd);
    return (backend == biosignal::ParserBackend::Simd) ? simdParser : scalarParser;
}

Napi::Object convertParseResultToJs(Napi::Env env,
                                    const biosignal::NatusParseResult& res,
                                    bool includeSamplesArray = true) {
    Napi::Object out = Napi::Object::New(env);
    out.Set("isNatus", Napi::Boolean::New(env, res.isNatus));
    out.Set("contentHash", Napi::String::New(env, res.contentHash));

    Napi::Object meta = Napi::Object::New(env);
    meta.Set("patientId", Napi::String::New(env, res.metadata.patientId));
    meta.Set("firstName", Napi::String::New(env, res.metadata.firstName));
    meta.Set("gender", Napi::String::New(env, res.metadata.gender));
    meta.Set("measurementType", Napi::String::New(env, res.metadata.measurementType));
    meta.Set("startTime", Napi::String::New(env, res.metadata.startTime));
    meta.Set("endTime", Napi::String::New(env, res.metadata.endTime));
    out.Set("metadata", meta);

    Napi::Array chArr = Napi::Array::New(env, res.channels.size());
    for (size_t i = 0; i < res.channels.size(); ++i) {
        const auto& ch = res.channels[i];
        Napi::Object chObj = Napi::Object::New(env);
        chObj.Set("channelNumber", Napi::Number::New(env, ch.channelNumber));
        chObj.Set("dataType", Napi::String::New(env, ch.dataType));
        chObj.Set("samplingFrequencyKhz", Napi::Number::New(env, ch.samplingFrequencyKhz));
        chObj.Set("subsampledKhz", Napi::Number::New(env, ch.subsampledKhz));
        chObj.Set("durationMs", Napi::Number::New(env, ch.durationMs));

        if (includeSamplesArray) {
            Napi::Float64Array samplesArr = Napi::Float64Array::New(env, ch.samples.size());
            if (!ch.samples.empty()) {
                std::memcpy(samplesArr.Data(), ch.samples.data(), ch.samples.size() * sizeof(double));
            }
            chObj.Set("samples", samplesArr);
        }

        // Raw IEEE-754 little-endian Float32 Buffer for compact zero-parse SQLite BLOB storage
        Napi::Buffer<uint8_t> f32Buf = Napi::Buffer<uint8_t>::New(env, ch.samples.size() * sizeof(float));
        if (!ch.samples.empty()) {
            biosignal::simd::convertDoublesToFloat32Simd(
                ch.samples.data(),
                reinterpret_cast<float*>(f32Buf.Data()),
                ch.samples.size()
            );
        }
        chObj.Set("samplesFloat32Buffer", f32Buf);

        chArr.Set(i, chObj);
    }
    out.Set("channels", chArr);
    return out;
}

class ParseNatusFileWorker : public Napi::AsyncWorker {
public:
    ParseNatusFileWorker(Napi::Env env,
                         std::shared_ptr<biosignal::NatusParser> parser,
                         std::string filePath,
                         bool includeSamples)
        : Napi::AsyncWorker(env),
          deferred_(Napi::Promise::Deferred::New(env)),
          parser_(std::move(parser)),
          filePath_(std::move(filePath)),
          includeSamples_(includeSamples) {}

    Napi::Promise Promise() { return deferred_.Promise(); }

    void Execute() override {
        try {
            result_ = parser_->parseFile(filePath_);
        } catch (const std::exception& e) {
            SetError(e.what());
        } catch (...) {
            SetError("Unknown native error in async parseFile");
        }
    }

    void OnOK() override {
        Napi::HandleScope scope(Env());
        deferred_.Resolve(convertParseResultToJs(Env(), result_, includeSamples_));
    }

    void OnError(const Napi::Error& e) override {
        Napi::HandleScope scope(Env());
        deferred_.Reject(e.Value());
    }

private:
    Napi::Promise::Deferred deferred_;
    std::shared_ptr<biosignal::NatusParser> parser_;
    std::string filePath_;
    bool includeSamples_;
    biosignal::NatusParseResult result_;
};

class ParseNatusFilesBatchWorker : public Napi::AsyncWorker {
public:
    ParseNatusFilesBatchWorker(Napi::Env env,
                               std::shared_ptr<biosignal::NatusParser> parser,
                               std::vector<std::string> filePaths,
                               size_t maxThreads,
                               bool includeSamples)
        : Napi::AsyncWorker(env),
          deferred_(Napi::Promise::Deferred::New(env)),
          parser_(std::move(parser)),
          filePaths_(std::move(filePaths)),
          maxThreads_(maxThreads),
          includeSamples_(includeSamples) {}

    Napi::Promise Promise() { return deferred_.Promise(); }

    void Execute() override {
        try {
            items_ = parser_->parseFilesParallel(filePaths_, maxThreads_);
        } catch (const std::exception& e) {
            SetError(e.what());
        } catch (...) {
            SetError("Unknown native error in async parseFilesParallel");
        }
    }

    void OnOK() override {
        Napi::Env env = Env();
        Napi::HandleScope scope(env);
        Napi::Array arr = Napi::Array::New(env, items_.size());
        for (size_t i = 0; i < items_.size(); ++i) {
            const auto& item = items_[i];
            Napi::Object obj = Napi::Object::New(env);
            obj.Set("filePath", Napi::String::New(env, item.filePath));
            obj.Set("ok", Napi::Boolean::New(env, item.ok));
            if (item.ok) {
                obj.Set("result", convertParseResultToJs(env, item.result, includeSamples_));
            } else {
                obj.Set("error", Napi::String::New(env, item.error));
            }
            arr.Set(i, obj);
        }
        deferred_.Resolve(arr);
    }

    void OnError(const Napi::Error& e) override {
        Napi::HandleScope scope(Env());
        deferred_.Reject(e.Value());
    }

private:
    Napi::Promise::Deferred deferred_;
    std::shared_ptr<biosignal::NatusParser> parser_;
    std::vector<std::string> filePaths_;
    size_t maxThreads_;
    bool includeSamples_;
    std::vector<biosignal::BatchParseItem> items_;
};

Napi::Value parseTextWithBackend(const Napi::CallbackInfo& info, biosignal::ParserBackend backend) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "String expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    try {
        std::string text = info[0].As<Napi::String>().Utf8Value();
        std::string fileName = info.Length() > 1 && info[1].IsString() ? info[1].As<Napi::String>().Utf8Value() : "";
        bool includeSamples = info.Length() > 2 && info[2].IsBoolean() ? info[2].As<Napi::Boolean>().Value() : true;
        auto parser = getParser(backend);
        biosignal::NatusParseResult res = parser->parseText(std::move(text), fileName);
        return convertParseResultToJs(env, res, includeSamples);
    } catch (const std::exception& e) {
        Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
        return env.Null();
    } catch (...) {
        Napi::Error::New(env, "Unknown native error in parseText").ThrowAsJavaScriptException();
        return env.Null();
    }
}

Napi::Value parseFileWithBackend(const Napi::CallbackInfo& info, biosignal::ParserBackend backend) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "File path string expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    try {
        std::string filePath = info[0].As<Napi::String>().Utf8Value();
        bool includeSamples = info.Length() > 1 && info[1].IsBoolean() ? info[1].As<Napi::Boolean>().Value() : true;
        auto parser = getParser(backend);
        biosignal::NatusParseResult res = parser->parseFile(filePath);
        return convertParseResultToJs(env, res, includeSamples);
    } catch (const std::exception& e) {
        Napi::Error::New(env, e.what()).ThrowAsJavaScriptException();
        return env.Null();
    } catch (...) {
        Napi::Error::New(env, "Unknown native error in parseFile").ThrowAsJavaScriptException();
        return env.Null();
    }
}

} // namespace

Napi::Value calculateCRC32(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "String expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    std::string text = info[0].As<Napi::String>().Utf8Value();
    uint32_t crc = biosignal::Crc32::calculate(text);
    return Napi::String::New(env, biosignal::Crc32::toHexString(crc));
}

Napi::Value calculateCRC32Simd(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "String expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    std::string text = info[0].As<Napi::String>().Utf8Value();
    uint32_t crc = biosignal::simd::crc32SlicingBy8(
        reinterpret_cast<const uint8_t*>(text.data()), text.size());
    return Napi::String::New(env, biosignal::simd::crc32ToHex(crc));
}

Napi::Value parseNatusText(const Napi::CallbackInfo& info) {
    return parseTextWithBackend(info, biosignal::ParserBackend::Scalar);
}

Napi::Value parseNatusFile(const Napi::CallbackInfo& info) {
    return parseFileWithBackend(info, biosignal::ParserBackend::Scalar);
}

Napi::Value parseNatusTextSimd(const Napi::CallbackInfo& info) {
    return parseTextWithBackend(info, biosignal::ParserBackend::Simd);
}

Napi::Value parseNatusFileSimd(const Napi::CallbackInfo& info) {
    return parseFileWithBackend(info, biosignal::ParserBackend::Simd);
}

Napi::Value parseNatusFileSimdAsync(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "File path string expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    std::string filePath = info[0].As<Napi::String>().Utf8Value();
    bool includeSamples = info.Length() > 1 && info[1].IsBoolean() ? info[1].As<Napi::Boolean>().Value() : true;
    auto* worker = new ParseNatusFileWorker(
        env, getParser(biosignal::ParserBackend::Simd), std::move(filePath), includeSamples);
    Napi::Promise promise = worker->Promise();
    worker->Queue();
    return promise;
}

Napi::Value parseNatusFilesBatchSimdAsync(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsArray()) {
        Napi::TypeError::New(env, "Array of file path strings expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    Napi::Array jsPaths = info[0].As<Napi::Array>();
    std::vector<std::string> filePaths;
    filePaths.reserve(jsPaths.Length());
    for (uint32_t i = 0; i < jsPaths.Length(); ++i) {
        Napi::Value v = jsPaths.Get(i);
        if (v.IsString()) {
            filePaths.push_back(v.As<Napi::String>().Utf8Value());
        }
    }
    size_t maxThreads = (info.Length() > 1 && info[1].IsNumber())
        ? static_cast<size_t>(std::max(0, info[1].As<Napi::Number>().Int32Value()))
        : 0;
    bool includeSamples = (info.Length() > 2 && info[2].IsBoolean())
        ? info[2].As<Napi::Boolean>().Value()
        : true;
    auto* worker = new ParseNatusFilesBatchWorker(
        env, getParser(biosignal::ParserBackend::Simd), std::move(filePaths), maxThreads, includeSamples);
    Napi::Promise promise = worker->Promise();
    worker->Queue();
    return promise;
}

Napi::Value findNearestTimePoint(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 2 || !info[0].IsNumber()) {
        Napi::TypeError::New(env, "Expected timeMs and timeSeries").ThrowAsJavaScriptException();
        return env.Null();
    }
    double timeMs = info[0].As<Napi::Number>().DoubleValue();
    std::vector<double> timeSeries;
    if (info[1].IsTypedArray()) {
        Napi::TypedArray typedArr = info[1].As<Napi::TypedArray>();
        if (typedArr.TypedArrayType() == napi_float64_array) {
            Napi::Float64Array f64 = typedArr.As<Napi::Float64Array>();
            timeSeries.assign(f64.Data(), f64.Data() + f64.ElementLength());
        } else {
            Napi::Object obj = typedArr.As<Napi::Object>();
            size_t len = typedArr.ElementLength();
            timeSeries.resize(len);
            for (size_t i = 0; i < len; ++i) {
                timeSeries[i] = obj.Get(static_cast<uint32_t>(i)).As<Napi::Number>().DoubleValue();
            }
        }
    } else if (info[1].IsArray()) {
        Napi::Array arr = info[1].As<Napi::Array>();
        timeSeries.resize(arr.Length());
        for (uint32_t i = 0; i < arr.Length(); ++i) {
            timeSeries[i] = arr.Get(i).As<Napi::Number>().DoubleValue();
        }
    } else {
        return env.Null();
    }
    double res = biosignal::SignalProcessing::findNearestTimePoint(timeMs, timeSeries);
    return Napi::Number::New(env, res);
}

Napi::Value generateTimeSeries(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber()) {
        Napi::TypeError::New(env, "Expected subsampledKhz and durationMs").ThrowAsJavaScriptException();
        return env.Null();
    }
    double subsampledKhz = info[0].As<Napi::Number>().DoubleValue();
    double durationMs = info[1].As<Napi::Number>().DoubleValue();
    std::vector<double> ts = biosignal::SignalProcessing::generateTimeSeries(subsampledKhz, durationMs);
    Napi::Float64Array out = Napi::Float64Array::New(env, ts.size());
    if (!ts.empty()) {
        std::memcpy(out.Data(), ts.data(), ts.size() * sizeof(double));
    }
    return out;
}

Napi::Value buildSignalPoints(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 3) {
        Napi::TypeError::New(env, "Expected rawSamples, freqHz, durationMs").ThrowAsJavaScriptException();
        return env.Null();
    }

    double freqHz = info[1].IsNumber() ? info[1].As<Napi::Number>().DoubleValue() : 0.0;
    double durationMs = info[2].IsNumber() ? info[2].As<Napi::Number>().DoubleValue() : 0.0;

    size_t count = 0;
    Napi::Float64Array times;
    Napi::Float64Array values;

    if (info[0].IsTypedArray()) {
        Napi::TypedArray typedArr = info[0].As<Napi::TypedArray>();
        if (typedArr.TypedArrayType() == napi_float64_array) {
            Napi::Float64Array f64 = typedArr.As<Napi::Float64Array>();
            count = f64.ElementLength();
            times = Napi::Float64Array::New(env, count);
            values = Napi::Float64Array::New(env, count);
            biosignal::SignalProcessing::buildSignalSeries(
                f64.Data(), count, freqHz, durationMs, times.Data(), values.Data());
        } else if (typedArr.TypedArrayType() == napi_float32_array) {
            Napi::Float32Array f32 = typedArr.As<Napi::Float32Array>();
            count = f32.ElementLength();
            times = Napi::Float64Array::New(env, count);
            values = Napi::Float64Array::New(env, count);
            const double dtMs = biosignal::SignalProcessing::computeDtMs(count, freqHz, durationMs);
            biosignal::simd::generateLinearRoundedSimd(times.Data(), count, 0.0, dtMs, 1000.0);
            biosignal::simd::convertFloat32ToNegatedDoublesSimd(f32.Data(), values.Data(), count);
        } else if (typedArr.TypedArrayType() == napi_uint8_array) {
            // Node Buffer (from SQLite Float32 BLOB) is a Uint8Array in N-API
            Napi::Uint8Array u8 = typedArr.As<Napi::Uint8Array>();
            count = u8.ByteLength() / sizeof(float);
            times = Napi::Float64Array::New(env, count);
            values = Napi::Float64Array::New(env, count);
            const double dtMs = biosignal::SignalProcessing::computeDtMs(count, freqHz, durationMs);
            biosignal::simd::generateLinearRoundedSimd(times.Data(), count, 0.0, dtMs, 1000.0);
            biosignal::simd::convertFloat32BytesToNegatedDoublesSimd(u8.Data(), values.Data(), count);
        } else {
            Napi::Object obj = typedArr.As<Napi::Object>();
            count = typedArr.ElementLength();
            times = Napi::Float64Array::New(env, count);
            values = Napi::Float64Array::New(env, count);
            double* valDst = values.Data();
            for (size_t i = 0; i < count; ++i) {
                valDst[i] = obj.Get(static_cast<uint32_t>(i)).As<Napi::Number>().DoubleValue();
            }
            biosignal::SignalProcessing::buildSignalSeries(
                valDst, count, freqHz, durationMs, times.Data(), valDst);
        }
    } else if (info[0].IsString()) {
        std::string rawStr = info[0].As<Napi::String>().Utf8Value();
        std::vector<double> parsed = biosignal::simd::parseSamplesSimd(rawStr, 1.0);
        count = parsed.size();
        times = Napi::Float64Array::New(env, count);
        values = Napi::Float64Array::New(env, count);
        biosignal::SignalProcessing::buildSignalSeries(
            parsed.data(), count, freqHz, durationMs, times.Data(), values.Data());
    } else if (info[0].IsArray()) {
        Napi::Array arr = info[0].As<Napi::Array>();
        count = arr.Length();
        times = Napi::Float64Array::New(env, count);
        values = Napi::Float64Array::New(env, count);
        double* valDst = values.Data();
        for (uint32_t i = 0; i < arr.Length(); ++i) {
            valDst[i] = arr.Get(i).As<Napi::Number>().DoubleValue();
        }
        biosignal::SignalProcessing::buildSignalSeries(
            valDst, count, freqHz, durationMs, times.Data(), valDst);
    } else {
        times = Napi::Float64Array::New(env, 0);
        values = Napi::Float64Array::New(env, 0);
    }

    Napi::Object result = Napi::Object::New(env);
    result.Set("times", times);
    result.Set("values", values);
    result.Set("length", Napi::Number::New(env, static_cast<double>(count)));
    return result;
}

Napi::Value getSimdCapabilities(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    Napi::Object caps = Napi::Object::New(env);
    caps.Set("avx2", Napi::Boolean::New(env, biosignal::simd::hasAvx2()));
    return caps;
}

Napi::Object init(Napi::Env env, Napi::Object exports) {
    exports.Set("calculateCRC32", Napi::Function::New(env, calculateCRC32));
    exports.Set("calculateCRC32Simd", Napi::Function::New(env, calculateCRC32Simd));
    exports.Set("parseNatusText", Napi::Function::New(env, parseNatusText));
    exports.Set("parseNatusFile", Napi::Function::New(env, parseNatusFile));
    exports.Set("parseNatusTextSimd", Napi::Function::New(env, parseNatusTextSimd));
    exports.Set("parseNatusFileSimd", Napi::Function::New(env, parseNatusFileSimd));
    exports.Set("parseNatusFileSimdAsync", Napi::Function::New(env, parseNatusFileSimdAsync));
    exports.Set("parseNatusFilesBatchSimdAsync", Napi::Function::New(env, parseNatusFilesBatchSimdAsync));
    exports.Set("findNearestTimePoint", Napi::Function::New(env, findNearestTimePoint));
    exports.Set("generateTimeSeries", Napi::Function::New(env, generateTimeSeries));
    exports.Set("buildSignalPoints", Napi::Function::New(env, buildSignalPoints));
    exports.Set("getSimdCapabilities", Napi::Function::New(env, getSimdCapabilities));
    return exports;
}

NODE_API_MODULE(biosignal_native, init)
