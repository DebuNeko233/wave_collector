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
    bool active = true;
    int xChannel = 0, yChannel = 1, ttlChannel = 2;
    int delay = 0; // Analog TTL sample index = XY sample index + delay.
    double threshold = 0, centerX = 0, centerY = 0, pxX = 160, pxY = 160;
    int invertX = 0, invertY = 0;
    int width = 800, height = 500;
    // unverified, high, low, raw, pulse. "raw" must be explicitly requested.
    std::string gate = "unverified";
    // "legacy" retains the old delta protocol for compatibility with existing CLI tests.
    // The UI always uses an exact, bounded sliding window.
    std::string window = "legacy";
    std::uint32_t pointLimit = 100000;
    double windowSeconds = 2.5;
    bool trajectory = false, dwell = true, antialias = true, visibilityFloor = true;
    std::string linkPolicy = "strict";
    double trajectoryTau = 0.2;
    std::uint64_t clearToken = 0;
    std::uint64_t requestId = 0;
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
    c.active = a.integer("--crt-active", 1, 0, 1) != 0;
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
    c.window = a.get("--crt-window", "legacy");
    if (c.window != "legacy" && c.window != "count" && c.window != "time" && c.window != "phosphor")
        throw std::runtime_error("Invalid point cloud window");
    const auto render = a.get("--crt-render", "points");
    if (render != "points" && render != "trajectory")
        throw std::runtime_error("Invalid CRT render mode");
    c.trajectory = render == "trajectory";
    if (c.trajectory && c.window == "legacy")
        throw std::runtime_error("CRT trajectory requires a retained window");
    c.trajectoryTau = crtNumber(a, "--crt-tau", .2, .02, 15);
    c.dwell = a.integer("--crt-dwell", 1, 0, 1) != 0;
    c.linkPolicy = a.get("--crt-link", "strict");
    if (c.linkPolicy != "strict" && c.linkPolicy != "adaptive" && c.linkPolicy != "continuous")
        throw std::runtime_error("Invalid CRT link policy");
    c.antialias = a.integer("--crt-aa", 1, 0, 1) != 0;
    c.visibilityFloor = a.integer("--crt-floor", 1, 0, 1) != 0;
    c.pointLimit = static_cast<std::uint32_t>(a.integer("--crt-points", 100000, 1000, 1000000));
    c.windowSeconds = crtNumber(a, "--crt-seconds", 2.5, 0.001, 60);
    c.clearToken = static_cast<std::uint64_t>(a.integer("--crt-clear", 0, 0, 2147483647));
    c.requestId = static_cast<std::uint64_t>(a.integer("--crt-request", 0, 0, 2147483647));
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

    // Bounded retained valid samples, including clipped ones. Every entry counts
    // towards N even if it lies outside the chosen display coordinate range.
    // The native engine keeps raw X/Y so display calibration can be changed
    // without pretending older points belonged to the new coordinate mapping.
    struct Point { std::uint64_t sample; float x, y; std::uint32_t pixel; std::uint8_t link; };
    static constexpr std::uint32_t Outside = UINT32_MAX;
    static constexpr std::size_t MaxPoints = 1000000;
    std::vector<Point> ring_;
    std::size_t head_ = 0, size_ = 0;
    std::vector<std::uint32_t> counts_;
    std::vector<std::uint64_t> lastHit_;
    std::uint64_t latestSample_ = 0;
    double rate_ = 1.0;
    std::optional<std::uint64_t> lastCountEviction_;
    Clock::time_point lastBounds_ {};
    std::array<double, 4> bounds_{};
    bool haveBounds_ = false;
    bool rolling() const { return c_.window != "legacy"; }
    const Point& oldest() const { return ring_[head_]; }
    struct ScreenPoint { double x, y; };
    ScreenPoint project(float x, float y) const {
        return {
            c_.width / 2.0 + (c_.invertX ? -1.0 : 1.0) * (double(x) - c_.centerX) * c_.pxX,
            c_.height / 2.0 - (c_.invertY ? -1.0 : 1.0) * (double(y) - c_.centerY) * c_.pxY
        };
    }
    std::uint32_t pixel(float x, float y) const {
        const auto [u, v] = project(x, y);
        if (!std::isfinite(u) || !std::isfinite(v) ||
            u < 0 || u >= c_.width || v < 0 || v >= c_.height) return Outside;
        return static_cast<std::uint32_t>(v) * c_.width + static_cast<std::uint32_t>(u);
    }
    void evict() {
        if (!size_) return;
        const auto p = oldest().pixel;
        if (p != Outside) --counts_[p];
        head_ = (head_ + 1) % MaxPoints;
        --size_;
    }
    std::uint64_t ageLimit() const {
        return static_cast<std::uint64_t>(std::max(1.0, std::ceil(c_.windowSeconds * rate_)));
    }
    void expire(std::uint64_t now) {
        if (!rolling()) return;
        if (c_.window != "count") {
            const auto duration = ageLimit();
            while (size_ && now >= oldest().sample && now - oldest().sample >= duration) evict();
        }
        while (size_ > c_.pointLimit) {
            lastCountEviction_ = oldest().sample;
            evict();
        }
    }
    void retain(float x, float y, std::uint64_t sample, std::uint32_t pos, std::uint8_t link) {
        if (size_ >= c_.pointLimit) {
            lastCountEviction_ = oldest().sample;
            evict();
        }
        ring_[(head_ + size_) % MaxPoints] = {sample, x, y, pos, link};
        ++size_;
        if (pos != Outside) {
            ++counts_[pos];
            lastHit_[pos] = sample;
        }
    }
public:
    explicit CrtDensity(CrtConfig c, int mask, double rate = 1.0) : c_(std::move(c)),
        channels_(channelsFromMask(mask)),
        bins_(static_cast<std::size_t>(c_.width) * c_.height, 0),
        rate_(rate > 0 ? rate : 1.0) {
        if (rolling()) {
            ring_.resize(MaxPoints);
            counts_.resize(static_cast<std::size_t>(c_.width) * c_.height, 0);
            lastHit_.resize(counts_.size(), 0);
        }
        for (std::size_t j = 0; j < channels_.size(); ++j) {
            if (channels_[j] == c_.xChannel) xi_ = static_cast<int>(j);
            if (channels_[j] == c_.yChannel) yi_ = static_cast<int>(j);
            if (channels_[j] == c_.ttlChannel) ti_ = static_cast<int>(j);
        }
        if (xi_ < 0 || yi_ < 0)
            throw std::runtime_error("CRT X/Y channels are not enabled");
    }
    // Change geometry/window without losing retained raw coordinates; a changed
    // input pair, TTL interpretation, or explicit clear requires a new history.
    bool reconfigure(const CrtConfig& next) {
        if (!rolling() || next.window == "legacy" || c_.xChannel != next.xChannel ||
            c_.yChannel != next.yChannel || c_.gate != next.gate ||
            (c_.gate != "raw" && (c_.ttlChannel != next.ttlChannel ||
             c_.delay != next.delay || c_.threshold != next.threshold)) ||
            c_.clearToken != next.clearToken) return false;
        const bool remap = c_.width != next.width || c_.height != next.height ||
            c_.centerX != next.centerX || c_.centerY != next.centerY ||
            c_.pxX != next.pxX || c_.pxY != next.pxY ||
            c_.invertX != next.invertX || c_.invertY != next.invertY;
        c_ = next;
        if (remap) {
            counts_.assign(static_cast<std::size_t>(c_.width) * c_.height, 0);
            lastHit_.assign(counts_.size(), 0);
            // Rebuild first so evictions always decrement the new projection.
            for (std::size_t i = 0; i < size_; ++i) {
                auto& p = ring_[(head_ + i) % MaxPoints];
                p.pixel = pixel(p.x, p.y);
                if (p.pixel != Outside) {
                    ++counts_[p.pixel];
                    lastHit_[p.pixel] = p.sample;
                }
            }
        }
        expire(latestSample_);
        lastBounds_ = {};
        haveBounds_ = false;
        return true;
    }
    // Replay reconstructs a bounded window on each seek. Reuse the allocated ring.
    void resetReplayWindow() {
        head_ = size_ = 0;
        latestSample_ = 0;
        lastCountEviction_.reset();
        haveBounds_ = false;
        lastBounds_ = {};
        std::fill(counts_.begin(), counts_.end(), 0);
        std::fill(lastHit_.begin(), lastHit_.end(), 0);
        input_ = visible_ = hidden_ = unknown_ = invalid_ = outside_ = saturated_ = dropped_ = 0;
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
        // Known TTL blanking filters samples without ending the visible trajectory.
        // Unknown/invalid samples and independent read blocks still end the run.
        bool havePreviousVisible = false;
        for (std::size_t i = 0; i < b.frames; ++i) {
            ++input_;
            latestSample_ = b.start + i;
            const float x = b.data[i * stride + xi_];
            const float y = b.data[i * stride + yi_];
            if (!std::isfinite(x) || !std::isfinite(y)) { ++invalid_; havePreviousVisible = false; continue; }
            bool show = false;
            if (c_.gate == "raw") show = true;
            else if (c_.gate == "unverified" || c_.gate == "pulse" || ti_ < 0) {
                ++unknown_; havePreviousVisible = false; continue;
            } else {
                // NORMAL blocks are independently triggered windows: NEVER read
                // TTL over a potentially discontinuous window boundary.
                const auto shifted = static_cast<std::int64_t>(i) + c_.delay;
                if (shifted < 0 || shifted >= static_cast<std::int64_t>(b.frames)) {
                    ++unknown_; havePreviousVisible = false; continue;
                }
                const auto ttl = b.data[static_cast<std::size_t>(shifted) * stride + ti_];
                if (!std::isfinite(ttl)) { ++unknown_; havePreviousVisible = false; continue; }
                const bool high = ttl >= c_.threshold;
                show = (c_.gate == "high") ? high : !high;
            }
            if (!show) { ++hidden_; continue; }
            ++visible_;
            if (rolling()) {
                const auto pos = pixel(x, y);
                if (pos == Outside) ++outside_;
                // Link successive visible samples within this valid run, even
                // when known blanked samples were filtered between the endpoints.
                // Low bits: 1=known block, 2=unverified file; bit 2=TTL-only gap.
                std::uint8_t link = 0;
                if (havePreviousVisible && size_) {
                    const auto& prev = ring_[(head_ + size_ - 1) % MaxPoints];
                    if (prev.sample < latestSample_) {
                        link = b.trajectoryLinks ? 1 : b.approximateLinks ? 2 : 0;
                        if (link && latestSample_ - prev.sample > 1) link |= 4;
                    }
                }
                retain(x, y, latestSample_, pos, link);
                havePreviousVisible = true;
                continue;
            }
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
        // Expire using the latest captured frame, including TTL blanked frames.
        expire(latestSample_);
    }
    // Q12 optical energy, separate from raw measurement counts.
    struct TrajectoryStats {
        uint64_t drawn = 0, approximate = 0, skipped = 0, bridged = 0;
        double voltageLimit = 0;
    };
    static double voltageStep(const Point& a, const Point& b) {
        return std::max(std::abs(double(a.x)-b.x), std::abs(double(a.y)-b.y));
    }
    double adaptiveVoltageLimit() const {
        // Robust original-voltage step estimate; independent of zoom.
        std::vector<double> steps;
        steps.reserve(4096);
        const auto stride = std::max<size_t>(1, size_ / 4096);
        for (size_t i = 1; i < size_ && steps.size() < 4096; i += stride) {
            const auto& p = ring_[(head_ + i) % MaxPoints];
            const auto& prev = ring_[(head_ + i - 1) % MaxPoints];
            if (!p.link || prev.sample + 1 != p.sample) continue;
            const auto d = voltageStep(prev,p);
            if (d > 0 && std::isfinite(d)) steps.push_back(d);
        }
        if (steps.empty()) return 0;
        auto mid = steps.begin() + (steps.size()-1)/2;
        std::nth_element(steps.begin(), mid, steps.end());
        return std::max(1e-8, 6.0 * *mid);
    }
    // Liang-Barsky clipping in continuous raster coordinates. Never clamp
    // each endpoint independently: that would invent a different line.
    bool clipTrajectory(ScreenPoint& a, ScreenPoint& b) const {
        const double dx = b.x - a.x, dy = b.y - a.y;
        double first = 0, last = 1;
        const auto edge = [&](double p, double q) {
            if (p == 0) return q >= 0;
            const double t = q / p;
            if (p < 0) first = std::max(first, t);
            else last = std::min(last, t);
            return first <= last;
        };
        if (!edge(-dx, a.x) || !edge(dx, c_.width - a.x) ||
            !edge(-dy, a.y) || !edge(dy, c_.height - a.y)) return false;
        const auto origin = a;
        a = {std::clamp(origin.x + first * dx, 0.0, double(c_.width)),
             std::clamp(origin.y + first * dy, 0.0, double(c_.height))};
        b = {std::clamp(origin.x + last * dx, 0.0, double(c_.width)),
             std::clamp(origin.y + last * dy, 0.0, double(c_.height))};
        return true;
    }
    // Integral of the unit triangular pixel reconstruction kernel. Integrating
    // over each major-axis pixel avoids staircase endpoints and uneven DDA hits.
    static double tentIntegral(double t) {
        if (t <= -1) return 0;
        if (t < 0) return .5 * (t + 1) * (t + 1);
        if (t < 1) return 1 - .5 * (1 - t) * (1 - t);
        return 1;
    }
    static double tentAverage(double a, double b, double center) {
        if (std::abs(b-a) < 1e-7)
            return std::max(0.0, 1 - std::abs((a+b)*.5-center));
        return std::clamp((tentIntegral(b-center)-tentIntegral(a-center))/(b-a), 0.0, 1.0);
    }
    std::vector<std::uint32_t> trajectoryEnergy(TrajectoryStats& stats) const {
        std::vector<std::uint32_t> energy(counts_.size(), 0);
        constexpr std::uint32_t unit = 4096;
        constexpr double strictMaxSteps = 32;
        std::size_t budget = 2000000;
        constexpr std::size_t lutSize = 2048;
        std::array<std::uint32_t, lutSize + 1> lut{};
        for (std::size_t i = 0; i <= lutSize; ++i)
            lut[i] = static_cast<std::uint32_t>(std::lround(unit * std::exp(-8.0 * i / lutSize)));
        const double ageScale = lutSize / (8.0 * c_.trajectoryTau * rate_);
        if (c_.linkPolicy == "adaptive") stats.voltageLimit = adaptiveVoltageLimit();
        const auto deposit = [&](int x, int y, std::uint32_t value) {
            if (x < 0 || x >= c_.width || y < 0 || y >= c_.height || !value) return;
            auto& e = energy[static_cast<size_t>(y) * c_.width + x];
            e = static_cast<std::uint32_t>(std::min<std::uint64_t>(
                UINT32_MAX, std::uint64_t(e) + value));
        };
        const auto spot = [&](ScreenPoint q, std::uint32_t weight) {
            if (!c_.antialias) {
                deposit(int(std::floor(q.x)), int(std::floor(q.y)), weight);
                return;
            }
            // Pixel centers are (i+0.5,j+0.5), consistent with point histogram
            // cell edges and the centered grid. Stationary points also preserve
            // their fractional position, instead of snapping to one pixel.
            const double x = q.x - .5, y = q.y - .5;
            const int ix = int(std::floor(x)), iy = int(std::floor(y));
            const double fx = x-ix, fy = y-iy;
            for (int j=0;j<=1;++j) for (int k=0;k<=1;++k) {
                const double w = (k ? fx : 1-fx) * (j ? fy : 1-fy);
                deposit(ix+k,iy+j,static_cast<std::uint32_t>(std::lround(weight*w)));
            }
        };
        for (std::size_t i = size_; i > 0; --i) {
            const auto& p = ring_[(head_ + i - 1) % MaxPoints];
            const double age = double(latestSample_ - p.sample) * ageScale;
            if (age >= lutSize) continue;
            const auto weight = lut[static_cast<std::size_t>(age)];
            const auto q = project(p.x,p.y);
            if (i > 1 && p.link) {
                const auto& prev = ring_[(head_ + i - 2) % MaxPoints];
                const bool blankGap = (p.link & 4) != 0;
                const auto provenance = p.link & 3;
                if (provenance && p.sample > prev.sample &&
                    (p.sample - prev.sample == 1 || blankGap)) {
                    auto a = project(prev.x,prev.y), b = q;
                    const double dx = b.x-a.x, dy = b.y-a.y;
                    const bool horizontal = std::abs(dx) >= std::abs(dy);
                    const double fullLength = std::max(std::abs(dx),std::abs(dy));
                    const bool allowed = c_.linkPolicy == "strict" ?
                        (provenance == 1 && (blankGap || fullLength <= strictMaxSteps)) :
                        (c_.linkPolicy == "continuous" || blankGap ||
                         voltageStep(prev,p) <= stats.voltageLimit);
                    if (fullLength > 1e-9 && allowed &&
                        ((p.pixel != Outside && prev.pixel != Outside) || clipTrajectory(a,b))) {
                        double majorA = horizontal ? a.x : a.y, majorB = horizontal ? b.x : b.y;
                        double minorA = horizontal ? a.y : a.x, minorB = horizontal ? b.y : b.x;
                        if (majorA > majorB) {
                            std::swap(majorA,majorB);
                            std::swap(minorA,minorB);
                        }
                        const int limit = horizontal ? c_.width : c_.height;
                        const double length = majorB-majorA;
                        if (length > 1e-9) {
                            const int first = std::max(0,int(std::floor(majorA)));
                            const int last = std::min(limit-1,int(std::ceil(majorB))-1);
                            const size_t columns = last >= first ? size_t(last-first+1) : 0;
                            // A unit major-axis interval touches at most four
                            // minor pixels; charge the worst case to stay bounded.
                            const size_t work = columns * (c_.antialias ? 4 : 1);
                            if (columns && budget >= work) {
                                budget -= work;
                                ++stats.drawn;
                                if (blankGap) ++stats.bridged;
                                if (provenance == 2 || blankGap) ++stats.approximate;
                                const double slope = (minorB-minorA)/length;
                                for (int k=first;k<=last;++k) {
                                    const double lo=std::max(majorA,double(k));
                                    const double hi=std::min(majorB,double(k+1));
                                    const double coverage=hi-lo;
                                    if (coverage <= 0) continue;
                                    const double v0=minorA+(lo-majorA)*slope;
                                    const double v1=minorA+(hi-majorA)*slope;
                                    const double physical=weight*coverage/(c_.dwell?fullLength:std::min(1.0,fullLength));
                                    // Visibility compensation is optical only.
                                    const double amount=std::max(physical,c_.visibilityFloor?weight*.2*coverage:0.0);
                                    const auto write = [&](int minor,double value) {
                                        const auto n=static_cast<std::uint32_t>(std::lround(std::max(0.0,value)));
                                        if(horizontal) deposit(k,minor,n); else deposit(minor,k,n);
                                    };
                                    if (!c_.antialias) {
                                        write(int(std::floor((v0+v1)*.5)),amount);
                                    } else {
                                        // Integrate exact fractional coverage across
                                        // each neighbor, rather than rounding the
                                        // original endpoints or intermediate samples.
                                        const int low=int(std::floor(std::min(v0,v1)-.5));
                                        const int high=int(std::ceil(std::max(v0,v1)-.5));
                                        for(int j=low;j<=high;++j)
                                            write(j,amount*tentAverage(v0,v1,j+.5));
                                    }
                                }
                                continue;
                            }
                        }
                    }
                    if (fullLength > 1e-9 && (p.pixel != Outside || prev.pixel != Outside))
                        ++stats.skipped;
                }
            }
            if (p.pixel != Outside) spot(q,weight);
        }
        return energy;
    }
    std::string windowPacket(bool final, std::uint64_t generation) {
        std::size_t occupied = 0;
        std::uint64_t inView = 0;
        std::uint32_t peak = 0;
        for (auto count : counts_) if (count) { ++occupied; inView += count; peak = std::max(peak, count); }
        TrajectoryStats trajectoryStats;
        const auto energy = c_.trajectory ? trajectoryEnergy(trajectoryStats) : std::vector<std::uint32_t>{};
        const auto& raster = c_.trajectory ? energy : counts_;
        const bool phosphor = !c_.trajectory && c_.window == "phosphor";
        const std::size_t cell = phosphor ? 5 : 4;
        const std::size_t rasterOccupied = c_.trajectory ?
            static_cast<std::size_t>(std::count_if(raster.begin(), raster.end(), [](auto v){return v != 0;})) : occupied;
        const bool dense = rasterOccupied * (4 + cell) > raster.size() * cell;
        std::vector<std::uint8_t> bytes;
        bytes.reserve(dense ? raster.size() * cell : rasterOccupied * (4 + cell));
        const auto put32 = [&](std::uint32_t v) {
            for (int shift = 0; shift < 32; shift += 8)
                bytes.push_back(static_cast<std::uint8_t>(v >> shift));
        };
        for (std::size_t i = 0; i < raster.size(); ++i) {
            const auto count = raster[i];
            if (!dense && !count) continue;
            if (!dense) put32(static_cast<std::uint32_t>(i));
            put32(count);
            if (phosphor) {
                // Last-hit age relative to this retained window, not a fake
                // extra point. No light from expired samples survives.
                const double fraction = count ? std::min(1.0,
                    double(latestSample_ - lastHit_[i]) / double(ageLimit())) : 1.0;
                bytes.push_back(static_cast<std::uint8_t>(std::lround(255 * fraction)));
            }
        }
        const double span = size_ ? (double(latestSample_ - oldest().sample) + 1.0) / rate_ : 0.0;
        // Retained sample bounds are refreshed at most once per second for a
        // deliberate one-shot fit, never used for moving auto-normalization.
        const auto now = Clock::now();
        if (!size_) haveBounds_ = false;
        else if (final || !haveBounds_ || now - lastBounds_ >= std::chrono::seconds(1)) {
            bounds_ = {oldest().x, oldest().x, oldest().y, oldest().y};
            for (std::size_t i = 0; i < size_; ++i) {
                const auto& p = ring_[(head_ + i) % MaxPoints];
                bounds_[0] = std::min(bounds_[0], double(p.x));
                bounds_[1] = std::max(bounds_[1], double(p.x));
                bounds_[2] = std::min(bounds_[2], double(p.y));
                bounds_[3] = std::max(bounds_[3], double(p.y));
            }
            haveBounds_ = true; lastBounds_ = now;
        }
        // Instantaneous snapshot, not additive: the renderer must replace its grid.
        std::ostringstream o;
        o << "{\"type\":\"crt_density\",\"generation\":" << generation
          << ",\"request_id\":" << c_.requestId
          << ",\"width\":" << c_.width << ",\"height\":" << c_.height
          << ",\"encoding\":\"" << (c_.trajectory ? (dense ? "dense_u32_energy" : "sparse_u32_u32_energy") :
                  (dense ? (phosphor ? "dense_u32_age8" : "dense_u32") :
                  (phosphor ? "sparse_u32_u32_age8" : "sparse_u32_u32"))) << "\""
          << ",\"trajectory_skipped_links\":" << trajectoryStats.skipped
          << ",\"trajectory_drawn_links\":" << trajectoryStats.drawn
          << ",\"trajectory_approximate_links\":" << trajectoryStats.approximate
          << ",\"trajectory_bridged_links\":" << trajectoryStats.bridged
          << ",\"trajectory_voltage_limit\":" << trajectoryStats.voltageLimit
          << ",\"trajectory_link_policy\":" << quoted(c_.linkPolicy)
          << ",\"data_base64\":\"" << crtBase64(bytes) << "\""
          << ",\"window_mode\":\"" << c_.window << "\""
          << ",\"window_seconds\":" << c_.windowSeconds
          << ",\"retained_points\":" << size_ << ",\"in_view_points\":" << inView
          << ",\"occupied_pixels\":" << occupied << ",\"peak_hits\":" << peak
          << ",\"point_limit\":" << c_.pointLimit
          << ",\"coverage_s\":" << std::setprecision(9) << span
          << ",\"count_limited\":" << (c_.window != "count" && lastCountEviction_ &&
                  latestSample_ - *lastCountEviction_ < ageLimit() ? "true" : "false")
          << ",\"processed\":" << input_ << ",\"visible\":" << visible_
          << ",\"blanked\":" << hidden_ << ",\"unknown\":" << unknown_
          << ",\"invalid\":" << invalid_ << ",\"out_of_range\":" << outside_
          << ",\"saturated_hits\":0,\"display_dropped_frames\":" << dropped_;
        if (haveBounds_) o << ",\"bounds\":[" << bounds_[0] << ',' << bounds_[1] << ','
                           << bounds_[2] << ',' << bounds_[3] << ']';
        o << ",\"final\":" << (final ? "true" : "false") << '}';
        return o.str();
    }
    std::string packet(bool final = false, std::uint64_t generation = 0) {
        if (rolling()) return windowPacket(final, generation);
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
