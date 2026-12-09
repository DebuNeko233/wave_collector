#pragma once
// NV6200A CRT raster: process EVERY acquired X/Y/analog-TTL frame on a
// separate bounded preview worker, never in the Electron render thread.
// Only display bins are quantized/saturated. .zwraw raw capture is untouched.
#include <cstdint>
#include <vector>
#include <cmath>
#include <algorithm>
#include <string>
#include <stdexcept>
#include <sstream>
#include <iomanip>
#include <array>

struct CrtConfig {
    bool enabled = false;
    int xChannel = 0, yChannel = 1, ttlChannel = 2;
    int delay = 0; // Analog TTL sample index = XY sample index + delay.
    double threshold = 0, centerX = 0, centerY = 0, pxX = 160, pxY = 160;
    int invertX = 0, invertY = 0;
    int width = 800, height = 500;
    // unverified, high, low, raw, pulse. "raw" must be explicitly requested.
    std::string gate = "unverified";
};
static double crtNumber(const Args& a, const char* key, double fallback, double lo, double hi) {
    const auto v = a.get(key);
    if (v.empty()) return fallback;
    std::size_t end = 0;
    double n = 0;
    try { n = std::stod(v, &end); }
    catch (...) { throw std::runtime_error(std::string("Invalid ") + key); }
    if (!std::isfinite(n) || n < lo || n > hi || end != v.size())
        throw std::runtime_error(std::string("Invalid ") + key);
    return n;
}
static CrtConfig crtConfiguration(const Args& a) {
    CrtConfig c;
    c.enabled = a.get("--crt-enabled", "0") == "1";
    if (!c.enabled) return c;
    c.xChannel = static_cast<int>(a.integer("--crt-x", 0, 0, 3));
    c.yChannel = static_cast<int>(a.integer("--crt-y", 1, 0, 3));
    c.ttlChannel = static_cast<int>(a.integer("--crt-ttl", 2, 0, 3));
    c.delay = static_cast<int>(a.integer("--crt-delay", 0, -2048, 2048));
    c.width = static_cast<int>(a.integer("--crt-width", 800, 160, 960));
    c.height = static_cast<int>(a.integer("--crt-height", 500, 160, 640));
    c.threshold = crtNumber(a, "--crt-threshold", 0, -100, 100);
    c.centerX = crtNumber(a, "--crt-center-x", 0, -100, 100);
    c.centerY = crtNumber(a, "--crt-center-y", 0, -100, 100);
    c.pxX = crtNumber(a, "--crt-px-x", 160, 1, 2000);
    c.pxY = crtNumber(a, "--crt-px-y", 160, 1, 2000);
    c.invertX = static_cast<int>(a.integer("--crt-invert-x", 0, 0, 1));
    c.invertY = static_cast<int>(a.integer("--crt-invert-y", 0, 0, 1));
    c.gate = a.get("--crt-gate", "unverified");
    if (c.gate != "unverified" && c.gate != "high" && c.gate != "low" &&
        c.gate != "raw" && c.gate != "pulse")
        throw std::runtime_error("Invalid CRT TTL gate");
    if (c.xChannel == c.yChannel ||
        (c.gate != "raw" && (c.xChannel == c.ttlChannel || c.yChannel == c.ttlChannel)))
        throw std::runtime_error("CRT X/Y/TTL must be independent channels");
    return c;
}
static std::string crtBase64(const std::vector<std::uint8_t>& data) {
    constexpr char alphabet[] =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve((data.size() + 2) / 3 * 4);
    std::size_t i = 0;
    for (; i + 3 <= data.size(); i += 3) {
        std::uint32_t n = (std::uint32_t(data[i]) << 16) |
                           (std::uint32_t(data[i + 1]) << 8) | data[i + 2];
        out.push_back(alphabet[(n >> 18) & 63]);
        out.push_back(alphabet[(n >> 12) & 63]);
        out.push_back(alphabet[(n >> 6) & 63]);
        out.push_back(alphabet[n & 63]);
    }
    if (i < data.size()) {
        std::uint32_t n = std::uint32_t(data[i]) << 16;
        if (i + 1 < data.size()) n |= std::uint32_t(data[i + 1]) << 8;
        out.push_back(alphabet[(n >> 18) & 63]);
        out.push_back(alphabet[(n >> 12) & 63]);
        out.push_back(i + 1 < data.size() ? alphabet[(n >> 6) & 63] : '=');
        out.push_back('=');
    }
    return out;
}
class CrtDensity {
    CrtConfig c_;
    std::vector<int> channels_;
    int xi_ = -1, yi_ = -1, ti_ = -1;
    std::vector<std::uint16_t> bins_;
    std::vector<std::uint32_t> touched_;
    std::uint64_t input_ = 0, visible_ = 0, hidden_ = 0, unknown_ = 0;
    std::uint64_t invalid_ = 0, outside_ = 0, saturated_ = 0;
    std::uint64_t dropped_ = 0;
public:
    explicit CrtDensity(CrtConfig c, int mask) : c_(std::move(c)),
        channels_(channelsFromMask(mask)),
        bins_(static_cast<std::size_t>(c_.width) * c_.height, 0) {
        for (std::size_t j = 0; j < channels_.size(); ++j) {
            if (channels_[j] == c_.xChannel) xi_ = static_cast<int>(j);
            if (channels_[j] == c_.yChannel) yi_ = static_cast<int>(j);
            if (channels_[j] == c_.ttlChannel) ti_ = static_cast<int>(j);
        }
        if (xi_ < 0 || yi_ < 0)
            throw std::runtime_error("CRT X/Y channels are not enabled");
    }
    void dropped(std::uint64_t frames) { dropped_ = frames; }
    std::uint64_t processed() const { return input_; }
    std::uint64_t visible() const { return visible_; }
    std::uint64_t hidden() const { return hidden_; }
    std::uint64_t unknown() const { return unknown_; }
    std::uint64_t outside() const { return outside_; }
    std::uint64_t invalid() const { return invalid_; }
    std::uint64_t saturated() const { return saturated_; }
    std::uint64_t droppedFrames() const { return dropped_; }

    void add(const Block& b) {
        if (b.data.size() != b.frames * channels_.size())
            throw std::runtime_error("CRT block shape mismatch");
        const auto stride = channels_.size();
        for (std::size_t i = 0; i < b.frames; ++i) {
            ++input_;
            const float x = b.data[i * stride + xi_];
            const float y = b.data[i * stride + yi_];
            if (!std::isfinite(x) || !std::isfinite(y)) { ++invalid_; continue; }
            bool show = false;
            if (c_.gate == "raw") show = true;
            else if (c_.gate == "unverified" || c_.gate == "pulse" || ti_ < 0) {
                ++unknown_; continue;
            } else {
                // NORMAL blocks are independently triggered windows: NEVER read
                // TTL over a potentially discontinuous window boundary.
                const auto shifted = static_cast<std::int64_t>(i) + c_.delay;
                if (shifted < 0 || shifted >= static_cast<std::int64_t>(b.frames)) {
                    ++unknown_; continue;
                }
                const auto ttl = b.data[static_cast<std::size_t>(shifted) * stride + ti_];
                if (!std::isfinite(ttl)) { ++unknown_; continue; }
                const bool high = ttl >= c_.threshold;
                show = (c_.gate == "high") ? high : !high;
            }
            if (!show) { ++hidden_; continue; }
            ++visible_;
            const double u = c_.width / 2.0 +
                (c_.invertX ? -1.0 : 1.0) * (static_cast<double>(x) - c_.centerX) * c_.pxX;
            const double v = c_.height / 2.0 -
                (c_.invertY ? -1.0 : 1.0) * (static_cast<double>(y) - c_.centerY) * c_.pxY;
            if (!std::isfinite(u) || !std::isfinite(v) ||
                u < 0 || u >= c_.width || v < 0 || v >= c_.height) {
                ++outside_; continue;
            }
            const auto pos = static_cast<std::size_t>(v) * c_.width +
                             static_cast<std::size_t>(u);
            auto& count = bins_[pos];
            if (count == 0) touched_.push_back(static_cast<std::uint32_t>(pos));
            if (count != UINT16_MAX) ++count;
            else ++saturated_; // Pixel hit count saturated; geometry still present.
        }
    }
    std::string packet(bool final = false, std::uint64_t generation = 0) {
        // Adaptive lossless binary transport for uint16 per-pixel DELTA hit counts.
        // Either [uint32 index, uint16 count] pairs or full uint16 array.
        const bool dense = touched_.size() * 6 >
            static_cast<std::size_t>(c_.width) * c_.height * 2;
        std::vector<std::uint8_t> bytes;
        bytes.reserve(dense ? bins_.size() * 2 : touched_.size() * 6);
        const auto add16 = [&](std::uint16_t v) {
            bytes.push_back(static_cast<std::uint8_t>(v));
            bytes.push_back(static_cast<std::uint8_t>(v >> 8));
        };
        if (dense) {
            for (auto n : bins_) add16(n);
        } else {
            for (const auto pos : touched_) {
                bytes.push_back(static_cast<std::uint8_t>(pos));
                bytes.push_back(static_cast<std::uint8_t>(pos >> 8));
                bytes.push_back(static_cast<std::uint8_t>(pos >> 16));
                bytes.push_back(static_cast<std::uint8_t>(pos >> 24));
                add16(bins_[pos]);
            }
        }
        for (auto pos : touched_) bins_[pos] = 0;
        touched_.clear();
        std::ostringstream o;
        o << "{\"type\":\"crt_density\",\"generation\":" << generation
          << ",\"width\":" << c_.width
          << ",\"height\":" << c_.height
          << ",\"encoding\":\"" << (dense ? "dense_u16" : "sparse_u32_u16") << "\""
          << ",\"data_base64\":\"" << crtBase64(bytes) << "\""
          << ",\"processed\":" << input_ << ",\"visible\":" << visible_
          << ",\"blanked\":" << hidden_ << ",\"unknown\":" << unknown_
          << ",\"invalid\":" << invalid_ << ",\"out_of_range\":" << outside_
          << ",\"saturated_hits\":" << saturated_
          << ",\"display_dropped_frames\":" << dropped_
          << ",\"final\":" << (final ? "true" : "false") << '}';
        return o.str();
    }
};
