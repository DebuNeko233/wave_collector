#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>
#ifdef _WIN32
#include <windows.h>
#endif

namespace fs = std::filesystem;
using Clock = std::chrono::steady_clock;
static std::mutex logMutex;
static std::atomic<bool> shouldStop{false};

static void send(const std::string& text) {
    std::lock_guard lk(logMutex);
    std::cout << text << '\n' << std::flush;
}
static std::string quoted(const std::string& v) {
    std::ostringstream o; o << '"';
    for (unsigned char c : v) {
        switch (c) {
        case '"': o << "\\\""; break;
        case '\\': o << "\\\\"; break;
        case '\n': o << "\\n"; break;
        case '\r': o << "\\r"; break;
        case '\t': o << "\\t"; break;
        default: if (c < 32) { o << "\\u" << std::hex << std::setw(4) << std::setfill('0') << (int)c << std::dec; }
                 else o << (char)c;
        }
    }
    return o.str() + '"';
}
static std::string err(const std::string& msg) { return "{\"type\":\"error\",\"message\":" + quoted(msg) + "}"; }
struct Args {
    std::map<std::string, std::string> entries;
    Args(int argc, char** argv) {
        for (int i = 1; i < argc; ++i) {
            std::string k = argv[i];
            if (k.rfind("--", 0) != 0) throw std::runtime_error("Unknown option " + k);
            if (i + 1 >= argc || std::string(argv[i+1]).rfind("--", 0) == 0) throw std::runtime_error("Missing value for " + k);
            entries[k] = argv[++i];
        }
    }
    std::string get(const std::string& key, const std::string& def = "") const {
        if (auto it = entries.find(key); it != entries.end()) return it->second;
        return def;
    }
    int64_t integer(const std::string& key, int64_t def, int64_t min, int64_t max) const {
        std::string raw = get(key); if (raw.empty()) return def;
        size_t pos = 0; long long n = std::stoll(raw, &pos);
        if (pos != raw.size() || n < min || n > max) throw std::runtime_error("Invalid " + key);
        return n;
    }
};
static const std::vector<double> kMockRates{1000, 10000, 20000, 50000, 125000, 250000, 500000, 1000000};
static std::vector<int> channelsFromMask(int mask) {
    if (mask < 1 || mask > 15) throw std::runtime_error("Channel mask must be 1..15");
    std::vector<int> ch;
    for (int i = 0; i < 4; ++i) if ((mask >> i) & 1) ch.push_back(i);
    return ch;
}
static std::vector<std::string> split(const std::string& s, char sep) {
    std::stringstream ss(s); std::vector<std::string> result; std::string item;
    while (std::getline(ss, item, sep)) result.push_back(item);
    return result;
}
static std::string nowStamp() {
    auto t = std::chrono::system_clock::to_time_t(std::chrono::system_clock::now());
    std::tm tm{};
#ifdef _WIN32
    localtime_s(&tm, &t);
#else
    localtime_r(&t, &tm);
#endif
    std::ostringstream o; o << std::put_time(&tm, "%Y%m%d_%H%M%S"); return o.str();
}
static fs::path fromUtf8(const std::string& text) {
    std::u8string u8;
    u8.reserve(text.size());
    for (unsigned char c : text) u8.push_back(static_cast<char8_t>(c));
    return fs::path(u8);
}
static std::string utf8path(const fs::path& p) {
#ifdef _WIN32
    auto u8 = p.u8string();
    return std::string(u8.begin(), u8.end());
#else
    return p.string();
#endif
}
static uint64_t nowMillis() {
    return (uint64_t)std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
}
// Canonical payload: interleaved little-endian float32 VOLTS in ascending enabled-channel order.
// The vendor SDK supplies sample codes; voltage scaling is nominal until calibrated with the real probes.
#pragma pack(push, 1)
struct Header {
    char magic[8]{'Z','W','R','A','W','0','1','\0'};
    uint32_t version = 1;
    uint32_t channelMask = 0;
    uint32_t channelCount = 0;
    uint32_t sampleFormat = 1; // 1 = interleaved float32 volts, little endian
    double sampleRateHz = 0;
    uint64_t startIndex = 0;
    uint64_t sampleCount = 0;
    uint64_t startUnixMs = 0;
    uint8_t reserved[8]{};
};
#pragma pack(pop)
static_assert(sizeof(Header) == 64);

// SDK voltage table; indices match the HT6004BX relay vertical range.
static constexpr std::array<double, 12> kHardwareVoltsPerDiv{
    0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1.0, 2.0, 5.0, 10.0
};
static constexpr int kDefaultHardwareRange = 7;
using HardwareRanges = std::array<int, 4>;
static HardwareRanges parseHardwareRanges(const Args& args) {
    const auto raw = args.get("--range-indices", std::to_string(kDefaultHardwareRange) + "," +
        std::to_string(kDefaultHardwareRange) + "," + std::to_string(kDefaultHardwareRange) + "," +
        std::to_string(kDefaultHardwareRange));
    const auto fields = split(raw, ',');
    if (fields.size() != 4 || raw.empty() || raw.back() == ',')
        throw std::runtime_error("--range-indices requires four SDK indices in CH1-CH4 order");
    HardwareRanges ranges{};
    for (size_t i = 0; i < ranges.size(); ++i) {
        size_t pos = 0;
        const int value = std::stoi(fields[i], &pos);
        if (pos != fields[i].size() || value < 0 || value >= static_cast<int>(kHardwareVoltsPerDiv.size()))
            throw std::runtime_error("Invalid hardware voltage range index");
        ranges[i] = value;
    }
    return ranges;
}

class Device {
public:
    virtual ~Device() = default;
    virtual double connect(double requestRateHz, int mask, const HardwareRanges& ranges) = 0;
    virtual size_t acquire(size_t maxFrames, std::vector<float>& interleaved) = 0;
    virtual std::string source() const = 0;
    virtual std::string continuity() const = 0;
};
class MockDevice : public Device {
    double rate_ = 1e6;
    std::vector<int> channels_;
    uint64_t index_ = 0;
    uint32_t random_ = 0x12345678;
    Clock::time_point started_;
public:
    double connect(double requested, int mask, const HardwareRanges&) override {
        if (std::find(kMockRates.begin(), kMockRates.end(), requested) == kMockRates.end())
            throw std::runtime_error("Mock rate is not in the supported rate list");
        rate_ = requested; channels_ = channelsFromMask(mask); started_ = Clock::now(); return rate_;
    }
    size_t acquire(size_t n, std::vector<float>& dst) override {
        dst.resize(n * channels_.size());
        for (size_t i = 0; i < n; ++i) {
            for (size_t j = 0; j < channels_.size(); ++j) {
                const auto channel = channels_[j];
                double cycles = (double)(index_ + i) * (450.0 + 35.0 * channel) / rate_ + channel * .11;
                double phase = cycles - std::floor(cycles);
                double tri = 1.0 - 4.0 * std::abs(phase - .5);
                random_ = random_ * 1664525u + 1013904223u;
                double noise = ((int)((random_ >> 16) & 65535) - 32768) / 32768.0 * .003;
                dst[i * channels_.size() + j] = (float)(tri * (.6 + .1 * channel) + noise);
            }
        }
        index_ += n;
        auto deadline = started_ + std::chrono::duration_cast<Clock::duration>(std::chrono::duration<double>((double)index_ / rate_));
        if (Clock::now() < deadline) std::this_thread::sleep_until(deadline);
        return n;
    }
    std::string source() const override { return "synthetic"; }
    std::string continuity() const override { return "generated_contiguous"; }
};

#ifdef _WIN32
#include "hantek_device.h"
#endif

struct Segment {
    std::string name;
    uint64_t startIndex = 0;
    uint64_t count = 0;
};
struct Block { uint64_t start = 0; size_t frames = 0; std::uint64_t crtGeneration = 0; std::vector<float> data; bool trajectoryLinks = true; uint64_t captureEndMs = 0; bool approximateLinks = false; };
struct CaptureIndexEntry { uint64_t start, frames, hostEndUnixMs; };
static_assert(sizeof(CaptureIndexEntry) == 24);
static constexpr char kCaptureIndexMagic[8] = {'Z','W','I','D','X','0','1','\0'};
class BlockQueue {
    std::mutex mu_; std::condition_variable hasItems_, hasRoom_;
    std::vector<Block> queue_;
    size_t read_ = 0, write_ = 0, used_ = 0;
    bool done_ = false;
public:
    explicit BlockQueue(size_t slots) : queue_(slots) {}
    bool push(Block&& b) {
        std::unique_lock lk(mu_);
        if (!hasRoom_.wait_for(lk, std::chrono::seconds(2), [&]{ return used_ < queue_.size() || done_; })) return false;
        if (done_) return false;
        queue_[write_] = std::move(b); write_ = (write_ + 1) % queue_.size(); ++used_;
        hasItems_.notify_one(); return true;
    }
    // Nonblocking display queue; capture/writer threads must never await a renderer.
    bool tryPush(const Block& b) {
        std::lock_guard lk(mu_);
        if (done_ || used_ >= queue_.size()) return false;
        queue_[write_] = b;
        write_ = (write_ + 1) % queue_.size();
        ++used_;
        hasItems_.notify_one();
        return true;
    }
    bool pop(Block& b) {
        std::unique_lock lk(mu_);
        hasItems_.wait(lk, [&]{ return used_ > 0 || done_; });
        if (used_ == 0) return false;
        b = std::move(queue_[read_]); read_ = (read_ + 1) % queue_.size(); --used_;
        hasRoom_.notify_one(); return true;
    }
    void finish() {
        std::lock_guard lk(mu_); done_ = true; hasItems_.notify_all(); hasRoom_.notify_all();
    }
    size_t size() { std::lock_guard lk(mu_); return used_; }
};
static void preview(const Block& b, int mask, double rate, int ttlChannel, int ttlDelaySamples) {
    if (b.frames == 0) return;
    auto channels = channelsFromMask(mask);
    const size_t buckets = std::min<size_t>(360, b.frames);
    std::ostringstream o; o << "{\"type\":\"preview\",\"start_index\":" << b.start << ",\"frames\":" << b.frames << ",\"rate\":" << rate << ",\"data\":[";
    for (size_t j = 0; j < channels.size(); ++j) {
        if (j) o << ',';
        o << '[';
        for (size_t k = 0; k < buckets; ++k) {
            size_t first = k * b.frames / buckets;
            size_t end = std::max(first+1, (k+1) * b.frames / buckets);
            float lo = std::numeric_limits<float>::infinity(), hi = -std::numeric_limits<float>::infinity();
            for (size_t i = first; i < std::min(end, b.frames); ++i) {
                float v = b.data[i * channels.size() + j]; lo = std::min(lo, v); hi = std::max(hi, v);
            }
            if (k) o << ',';
            o << '[' << std::setprecision(6) << lo << ',' << hi << ']';
        }
        o << ']';
    }
    // Bounded, time-aligned samples for XY; the recorder still writes all frames.
    constexpr size_t maxPoints = 512;
    const size_t stride = std::max<size_t>(1, (b.frames + maxPoints - 1) / maxPoints);
    o << "],\"aligned_samples\":[";
    for (size_t i = 0; i < b.frames; i += stride) {
        if (i) o << ',';
        o << '[';
        for (size_t j = 0; j < channels.size(); ++j) {
            if (j) o << ',';
            o << std::setprecision(7) << b.data[i * channels.size() + j];
        }
        o << ']';
    }
    // TTL is an ADC channel in this application, NOT a verified digital input.
    // Read TTL at the exact original integer sample offset BEFORE decimation.
    // Null denotes samples outside the block or a missing TTL channel; never fake
    // unknown TTL as zero, and never interpolate the digital gate.
    o << "],\"ttl_aligned\":[";
    const auto ttl = std::find(channels.begin(), channels.end(), ttlChannel);
    const bool ttlEnabled = ttl != channels.end();
    const std::size_t ttlPosition = ttlEnabled ? static_cast<std::size_t>(ttl - channels.begin()) : 0;
    for (size_t i = 0; i < b.frames; i += stride) {
        if (i) o << ',';
        const std::int64_t offsetIndex = static_cast<std::int64_t>(i) +
                                         static_cast<std::int64_t>(ttlDelaySamples);
        if (!ttlEnabled || offsetIndex < 0 ||
            offsetIndex >= static_cast<std::int64_t>(b.frames)) {
            o << "null";
        } else {
            o << std::setprecision(7)
              << b.data[static_cast<size_t>(offsetIndex) * channels.size() + ttlPosition];
        }
    }
    send(o.str() + "]}");
}
#include "crt_density.h"

// Only the display worker reconfigures. Recording and SDK state never change.
struct CrtLiveControl {
    std::mutex mutex;
    CrtConfig config;
    std::uint64_t generation = 0;
};
static CrtConfig crtFromCommand(const std::string& line) {
    std::istringstream stream(line.substr(4));
    std::vector<std::string> values{"zw_acq"};
    std::string token;
    while (stream >> token) {
        values.push_back(token);
        if (values.size() > 80) throw std::runtime_error("CRT command too long");
    }
    std::vector<char*> argv;
    for (auto& v : values) argv.push_back(v.data());
    Args cfg(static_cast<int>(argv.size()), argv.data());
    const CrtConfig next = crtConfiguration(cfg);
    if (!next.enabled) throw std::runtime_error("Live CRT command requires --crt-enabled 1");
    return next;
}

static void writeMetadata(const fs::path& folder, const std::string& source, const std::string& continuity,
                          const std::vector<std::string>& names, int mask, double requested, double actual,
                          const std::string& unit, uint64_t total, const std::vector<Segment>& seg,
                          const HardwareRanges& ranges) {
    std::ofstream f(folder / "metadata.json", std::ios::binary | std::ios::trunc);
    if (!f) throw std::runtime_error("Cannot write metadata.json");
    f << "{\n  \"format\": \"zwraw-v1\",\n  \"source\": " << quoted(source)
      << ",\n  \"continuity\": " << quoted(continuity)
      << ",\n  \"channel_mask\": " << mask
      << ",\n  \"requested_rate_hz\": " << std::setprecision(14) << requested
      << ",\n  \"actual_rate_hz\": " << actual
      << ",\n  \"canonical_unit\": \"V\",\n  \"display_unit\": " << quoted(unit)
      << ",\n  \"total_frames\": " << total << ",\n  \"channel_names\": [";
    for (size_t i=0;i<names.size();++i) { if (i) f << ','; f << quoted(names[i]); }
    f << "]";
    if (source == "hantek_sdk_direct_normal") {
        f << ",\n  \"hardware_range_indices\": [";
        for (size_t i = 0; i < ranges.size(); ++i) { if (i) f << ','; f << ranges[i]; }
        f << "],\n  \"hardware_volts_per_div\": [";
        for (size_t i = 0; i < ranges.size(); ++i) {
            if (i) f << ',';
            f << kHardwareVoltsPerDiv.at(ranges[i]);
        }
        f << "]";
    }
    f << ",\n  \"segments\": [";
    for (size_t i=0;i<seg.size();++i) {
        if (i) f << ',';
        f << "\n    {\"file\": " << quoted(seg[i].name) << ", \"start_index\": " << seg[i].startIndex << ", \"frames\": " << seg[i].count << "}";
    }
    f << "\n  ]\n}\n";
    if (!f.good()) throw std::runtime_error("Failed writing metadata.json");
}
static int record(const Args& args, bool displayOnly = false) {
    const std::string source = args.get("--source", "mock");
    const fs::path root = fromUtf8(args.get("--output", "recordings"));
    const int mask = (int)args.integer("--mask", 3, 1, 15);
    const auto ch = channelsFromMask(mask);
    const double requested = (double)args.integer("--rate", 1000000, 100, 1000000000);
    const auto limit = (uint64_t)args.integer("--max-seconds", 0, 0, 86400);
    const int segSec = (int)args.integer("--segment-seconds", 60, 1, 3600);
    const int segMb = (int)args.integer("--segment-mb", 128, 1, 4096);
    const std::string unit = args.get("--unit", "mV");
    if (unit != "V" && unit != "mV") throw std::runtime_error("Unit must be V or mV");
    const int displayTTLChannel = static_cast<int>(args.integer("--display-ttl-channel", 2, 0, 3));
    const int displayTTLDelay = static_cast<int>(args.integer("--display-ttl-delay", 0, -2048, 2048));
    const CrtConfig crtConfig = crtConfiguration(args);
    if (crtConfig.enabled) {
        if (!(mask & (1 << crtConfig.xChannel)) || !(mask & (1 << crtConfig.yChannel)))
            throw std::runtime_error("CRT X/Y source channels must be enabled");
    }
    auto names = split(args.get("--names", "CH1|CH2|CH3|CH4"), '|');
    if (names.size() != 4) throw std::runtime_error("--names expects exactly four pipe-separated values");
    std::unique_ptr<Device> device;
    if (source == "mock") device = std::make_unique<MockDevice>();
#ifdef _WIN32
    else if (source == "hantek") device = std::make_unique<HantekDevice>();
#endif
    else throw std::runtime_error("Unknown source or unsupported OS: " + source);
    const auto ranges = parseHardwareRanges(args);
    const double rate = device->connect(requested, mask, ranges);
    // Repeated NORMAL trigger windows are not known to be gapless.
    if (!std::isfinite(rate) || rate <= 0) throw std::runtime_error("Invalid acquired sample rate");
    fs::path folder;
    // The monitor-only path MUST NOT create a recording folder or write raw data.
    if (!displayOnly) {
        fs::create_directories(root);
        folder = root / ("record_" + nowStamp());
        for (int i = 2; fs::exists(folder); ++i)
            folder = root / ("record_" + nowStamp() + "_" + std::to_string(i));
        fs::create_directories(folder);
    }
    const uint64_t startMs = nowMillis();
    uint64_t framesPerFile = (uint64_t)std::max(1.0, std::floor(rate * segSec));
    uint64_t bytesFrames = (uint64_t)segMb * 1024ULL * 1024ULL / (ch.size() * sizeof(float));
    framesPerFile = std::max<uint64_t>(1, std::min(framesPerFile, bytesFrames));
    const size_t blockFrames = (source == "hantek") ? 4096 : 8192;
    // 512 blocks ~ 16 MiB for 4 channels at 2k; actual capacity is 64MiB for 8k*4*4*128.
    BlockQueue queue(128);
    std::vector<Segment> segments;
    std::atomic<uint64_t> written{0};
    std::atomic<std::uint64_t> diskAvailable{std::numeric_limits<std::uint64_t>::max()};
    std::exception_ptr writerError;
    std::exception_ptr captureError;
    std::thread writer;
    if (!displayOnly) writer = std::thread([&]() {
        try {
            std::ofstream file;
            std::ofstream captureIndex(folder / "capture_index.bin", std::ios::binary | std::ios::trunc);
            captureIndex.write(kCaptureIndexMagic, sizeof(kCaptureIndexMagic));
            if (!captureIndex) throw std::runtime_error("Cannot write capture window index");
            Header h;
            uint64_t inFile = 0; int serial = 0;
            auto close = [&]() {
                if (!file.is_open()) return;
                h.sampleCount = inFile;
                file.seekp(0, std::ios::beg); file.write(reinterpret_cast<const char*>(&h), sizeof(h));
                file.flush(); if (!file.good()) throw std::runtime_error("Disk I/O error while closing segment");
                file.close();
                segments.back().count = inFile;
            };
            auto open = [&](uint64_t index) {
                ++serial;
                std::ostringstream name; name << "part_" << std::setw(4) << std::setfill('0') << serial << ".zwraw";
                segments.push_back({name.str(), index, 0});
                file.open(folder / name.str(), std::ios::binary | std::ios::trunc);
                if (!file) throw std::runtime_error("Cannot open recording segment for writing");
                h = Header{}; h.channelMask = mask; h.channelCount = (uint32_t)ch.size();
                h.sampleRateHz = rate; h.startIndex = index; h.startUnixMs = startMs;
                file.write(reinterpret_cast<const char*>(&h), sizeof(h));
                inFile = 0;
            };
            Block b;
            auto lastDiskCheck = Clock::now() - std::chrono::seconds(6);
            while (queue.pop(b)) {
                if (Clock::now() - lastDiskCheck >= std::chrono::seconds(5)) {
                    lastDiskCheck = Clock::now();
                    std::error_code diskError;
                    const auto space = fs::space(folder, diskError);
                    if (!diskError) {
                        diskAvailable = space.available;
                        if (space.available < 512ULL * 1024 * 1024) {
                            send("{\"type\":\"log\",\"message\":\"磁盘可用空间不足 512 MiB，已请求安全停止采集并保存\"}");
                            shouldStop = true;
                        }
                    }
                }
                const CaptureIndexEntry entry{b.start, static_cast<uint64_t>(b.frames), b.captureEndMs};
                captureIndex.write(reinterpret_cast<const char*>(&entry), sizeof(entry));
                if (!captureIndex) throw std::runtime_error("Capture window index write failed");
                size_t offset = 0;
                while (offset < b.frames) {
                    if (!file.is_open()) open(b.start + offset);
                    uint64_t n = std::min<uint64_t>(framesPerFile - inFile, b.frames - offset);
                    const auto* bytes = reinterpret_cast<const char*>(b.data.data() + offset * ch.size());
                    file.write(bytes, (std::streamsize)(n * ch.size() * sizeof(float)));
                    if (!file.good()) throw std::runtime_error("Disk I/O error: cannot write raw data");
                    offset += (size_t)n; inFile += n; written += n;
                    if (inFile == framesPerFile) close();
                }
            }
            close();
            captureIndex.flush();
            if (!captureIndex) throw std::runtime_error("Capture window index flush failed");
            captureIndex.close();
            writeMetadata(folder, device->source(), device->continuity(), names, mask, requested, rate, unit, written, segments, ranges);
        } catch (...) { writerError = std::current_exception(); shouldStop = true; }
    });
    // CRT preview has its own small nonblocking queue. The worker consumes
    // ALL delivered ADC frames and emits at most 10 density packets per second.
    // If it falls behind, visible missed frames are reported, never hidden.
    auto started = Clock::now();
    std::atomic<std::uint64_t> capturedFrames{0};
    std::unique_ptr<BlockQueue> crtQueue;
    std::thread crtWorker;
    std::atomic<uint64_t> crtDropped{0};
    std::atomic<std::uint64_t> crtResetDiscarded{0};
    auto crtLive = std::make_shared<CrtLiveControl>();
    crtLive->config = crtConfig;
    if (crtConfig.enabled) {
        crtQueue = std::make_unique<BlockQueue>(32);
        crtWorker = std::thread([&]() {
            try {
                std::uint64_t generation = 0, minimumGeneration = 0;
                bool active = crtConfig.active;
                auto density = std::make_unique<CrtDensity>(crtConfig, mask, rate);
                auto lastEmission = Clock::now();
                auto lastScopePreview = lastEmission;
                auto lastMetrics = lastEmission;
                Block next;
                while (crtQueue->pop(next)) {
                    CrtConfig newer;
                    std::uint64_t latest;
                    {
                        std::lock_guard lock(crtLive->mutex);
                        latest = crtLive->generation;
                        if (latest != generation) newer = crtLive->config;
                    }
                    if (latest != generation) {
                        generation = latest;
                        if (active != newer.active || !density->reconfigure(newer)) {
                            density = std::make_unique<CrtDensity>(newer, mask, rate);
                            minimumGeneration = generation;
                        }
                        active = newer.active;
                        // Never combine bins from different X/Y calibration or TTL gate.
                        send("{\"type\":\"crt_reconfigured\",\"generation\":" +
                             std::to_string(generation) + ",\"request_id\":" + std::to_string(newer.requestId) + "}");
                    }
                    if (next.crtGeneration < minimumGeneration) {
                        // Only a changed input/gate/clear invalidates queued
                        // raw samples. Geometry and retention changes reuse them.
                        crtResetDiscarded.fetch_add(next.frames);
                        continue;
                    }
                    if (active) density->add(next);
                    const auto now = Clock::now();
                    // Scope preview also runs in the CRT worker; acquisition
                    // must never block serializing JSON or Electron output.
                    if (now - lastScopePreview >= std::chrono::milliseconds(active ? 250 : 100)) {
                        preview(next, mask, rate, displayTTLChannel, displayTTLDelay);
                        lastScopePreview = now;
                    }
                    if (now - lastMetrics >= std::chrono::seconds(1)) {
                        std::ostringstream o;
                        o << "{\"type\":\"stats\",\"captured\":" << capturedFrames.load()
                          << ",\"written\":" << written.load()
                          << ",\"pending_blocks\":" << queue.size()
                          << ",\"display_pending_blocks\":" << crtQueue->size()
                          << ",\"display_dropped_frames\":" << crtDropped.load()
                          << ",\"display_reset_frames\":" << crtResetDiscarded.load()
                          << ",\"disk_free_bytes\":" << diskAvailable.load()
                          << ",\"elapsed_s\":" << std::fixed << std::setprecision(2)
                          << std::chrono::duration<double>(now - started).count() << '}';
                        send(o.str());
                        lastMetrics = now;
                    }
                    if (active && now - lastEmission >= std::chrono::milliseconds(125)) {
                        density->dropped(crtDropped.load());
                        send(density->packet(false, generation));
                        lastEmission = now;
                    }
                }
                if (active) {
                    density->dropped(crtDropped.load());
                    send(density->packet(true, generation));
                }
            } catch (const std::exception& ex) {
                send(err(std::string("CRT display worker stopped: ") + ex.what()));
            }
        });
    }
    send("{\"type\":\"started\",\"folder\":" + quoted(utf8path(folder)) + ",\"rate\":" + std::to_string(rate) +
         ",\"source\":" + quoted(device->source()) + ",\"continuity\":" + quoted(device->continuity()) +
         ",\"display_only\":" + std::string(displayOnly ? "true" : "false") +
         ",\"crt_density_active\":" + std::string(crtConfig.enabled ? "true" : "false") + "}");
    // Process exit terminates the detached stdin monitor; it never touches device state.
    std::thread([crtLive, crtEnabled = crtConfig.enabled, mask] {
        std::string line;
        while (std::getline(std::cin, line)) {
            if (line == "stop") { shouldStop = true; break; }
            if (line.rfind("crt ", 0) != 0 || !crtEnabled) continue;
            try {
                const auto next = crtFromCommand(line);
                auto enabled = channelsFromMask(mask);
                if (std::find(enabled.begin(), enabled.end(), next.xChannel) == enabled.end() ||
                    std::find(enabled.begin(), enabled.end(), next.yChannel) == enabled.end() ||
                    (next.gate != "raw" &&
                     std::find(enabled.begin(), enabled.end(), next.ttlChannel) == enabled.end()))
                    throw std::runtime_error("CRT input channels must be enabled");
                std::lock_guard lock(crtLive->mutex);
                crtLive->config = next;
                ++crtLive->generation;
            } catch (const std::exception& ex) {
                send(err(std::string("CRT display setting rejected: ") + ex.what()));
            }
        }
    }).detach();
    uint64_t frames = 0; auto lastPreview = Clock::now(); auto lastProgress = lastPreview;
    try {
        while (!shouldStop) {
            Block b; b.start = frames;
            b.frames = device->acquire(blockFrames, b.data);
            b.captureEndMs = nowMillis();
            if (b.frames == 0) { if (shouldStop.load()) break; throw std::runtime_error("Device returned no samples"); }
            // Validate data before queue; a broken buffer must not be recorded as valid.
            if (b.data.size() != b.frames * ch.size()) throw std::runtime_error("Device buffer length mismatch");
            frames += b.frames;
            capturedFrames.store(frames);
            if (crtQueue) {
                {
                    std::lock_guard lock(crtLive->mutex);
                    b.crtGeneration = crtLive->generation;
                }
                if (!crtQueue->tryPush(b)) crtDropped.fetch_add(b.frames);
            }
            auto now = Clock::now();
            if (!crtQueue && now - lastPreview >= std::chrono::milliseconds(100)) {
                preview(b, mask, rate, displayTTLChannel, displayTTLDelay);
                lastPreview = now;
            }
            if (!displayOnly && !queue.push(std::move(b)))
                throw std::runtime_error("Recorder buffer overflow: disk too slow, recording stopped");
            if (!crtQueue && now - lastProgress >= std::chrono::seconds(1)) {
                std::ostringstream o;
                o << "{\"type\":\"stats\",\"captured\":" << frames << ",\"written\":" << written.load()
                  << ",\"pending_blocks\":" << queue.size()
                  << ",\"display_pending_blocks\":" << (crtQueue ? crtQueue->size() : 0)
                  << ",\"display_dropped_frames\":" << crtDropped.load()
                  << ",\"disk_free_bytes\":" << diskAvailable.load()
                  << ",\"elapsed_s\":"
                  << std::fixed << std::setprecision(2) << std::chrono::duration<double>(now-started).count() << '}';
                send(o.str()); lastProgress = now;
            }
            if (limit && now - started >= std::chrono::seconds(limit)) shouldStop = true;
        }
    } catch (...) {
        captureError = std::current_exception(); shouldStop = true;
    }
    queue.finish();
    if (crtQueue) crtQueue->finish();
    if (writer.joinable()) writer.join();
    if (crtWorker.joinable()) crtWorker.join();
    if (writerError) std::rethrow_exception(writerError);
    if (captureError) std::rethrow_exception(captureError);
    send("{\"type\":\"stopped\",\"captured\":" + std::to_string(frames) + ",\"written\":" + std::to_string(written.load()) +
         ",\"folder\":" + quoted(utf8path(folder)) +
         ",\"display_only\":" + std::string(displayOnly ? "true" : "false") + "}");
    return 0;
}
struct FileDescriptor { fs::path path; Header h; uint64_t frames = 0; };
static std::vector<FileDescriptor> inspect(const fs::path& input) {
    std::vector<fs::path> paths;
    if (fs::is_regular_file(input)) paths.push_back(input);
    else if (fs::is_directory(input)) {
        for (const auto& e : fs::directory_iterator(input)) if (e.is_regular_file() && e.path().extension() == ".zwraw") paths.push_back(e.path());
    } else throw std::runtime_error("Input file or session directory not found");
    std::vector<FileDescriptor> files;
    for (const auto& p : paths) {
        std::ifstream f(p, std::ios::binary); Header h;
        if (!f.read(reinterpret_cast<char*>(&h), sizeof(h))) throw std::runtime_error("Truncated header: " + p.string());
        if (std::memcmp(h.magic, "ZWRAW01", 7) || h.version != 1 || h.sampleFormat != 1 || h.channelCount != channelsFromMask((int)h.channelMask).size())
            throw std::runtime_error("Invalid zwraw header: " + p.string());
        uint64_t expected = (uint64_t)sizeof(h) + h.sampleCount * h.channelCount * sizeof(float);
        if (h.sampleCount == 0 || fs::file_size(p) != expected) throw std::runtime_error("Truncated or unfinished raw segment: " + p.string());
        files.push_back({p,h,h.sampleCount});
    }
    if (files.empty()) throw std::runtime_error("No .zwraw files found");
    std::sort(files.begin(), files.end(), [](auto& a, auto& b){return a.h.startIndex < b.h.startIndex;});
    auto base = files.front().h;
    uint64_t next = base.startIndex;
    for (const auto& d : files) {
        if (d.h.channelMask != base.channelMask || d.h.channelCount != base.channelCount || d.h.sampleRateHz != base.sampleRateHz)
            throw std::runtime_error("Segment channel/rate configuration mismatch");
        if (d.h.startIndex != next) throw std::runtime_error("Gap or overlap in segment indices");
        next += d.frames;
    }
    return files;
}
static int exportCsv(const Args& args) {
    fs::path input = fromUtf8(args.get("--input")); if (input.empty()) throw std::runtime_error("--input required");
    fs::path out = fromUtf8(args.get("--output", "exports")); fs::create_directories(out);
    auto files = inspect(input); auto base = files.front().h;
    int requestedMask = (int)args.integer("--mask", base.channelMask, 1, 15);
    if ((requestedMask & (int)base.channelMask) != requestedMask) throw std::runtime_error("Selected channel is not present in recording");
    auto req = channelsFromMask(requestedMask), all = channelsFromMask((int)base.channelMask);
    uint64_t total = 0; for (auto& f : files) total += f.frames;
    uint64_t first = (uint64_t)args.integer("--start", 0, 0, (int64_t)total);
    uint64_t available = total - first;
    uint64_t count = (uint64_t)args.integer("--count", 0, 0, (int64_t)total);
    if (!count || count > available) count = available;
    uint64_t chunk = (uint64_t)args.integer("--points-per-file", 100000, 256, 200000);
    std::string unit = args.get("--unit", "mV"); if (unit != "V" && unit != "mV") throw std::runtime_error("Invalid unit");
    std::array<std::string,4> labels{"X1", "Y1", "X2", "Y2"};
    std::vector<int> positions;
    for (int channel : req) {
        auto it = std::find(all.begin(), all.end(), channel);
        positions.push_back((int)std::distance(all.begin(), it));
    }
    std::ofstream output; uint64_t currentCsvFrames = 0; uint64_t emitted = 0; int csvIndex = 0;
    auto close = [&]{ if (output.is_open()) { output.flush(); if (!output.good()) throw std::runtime_error("CSV write failed"); output.close(); } };
    auto open = [&](uint64_t globalStart) {
        ++csvIndex; std::ostringstream n; n << "export_" << std::setw(4) << std::setfill('0') << csvIndex << ".csv";
        output.open(out / n.str(), std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("Cannot open CSV output");
        output << "meta_key,meta_value,sample_index";
        for (int c : req) output << ',' << labels[c];
        output << "\n";
        auto meta = [&](const std::string& key, const std::string& val) {
            output << key << ',' << val << ',';
            for (size_t j=0;j<req.size();++j) output << ',';
            output << '\n';
        };
        meta("format", "zhuru-wave-v1");
        meta("sample_rate_hz", std::to_string(base.sampleRateHz));
        meta("channel_count", std::to_string(req.size()));
        std::string names; for (int c : req) { if (!names.empty()) names += '|'; names += labels[c]; }
        meta("channel_names", names);
        meta("amplitude_unit", unit);
        meta("synchronized", "true"); // frame indices aligned; hardware continuity is independent and may be unverified.
        meta("source", "zwraw-v1");
        meta("original_start_index", std::to_string(globalStart));
        currentCsvFrames = 0;
    };
    const double scale = (unit == "mV") ? 1000.0 : 1.0;
    uint64_t position = 0;
    std::vector<float> buf;
    for (auto& desc : files) {
        if (emitted >= count) break;
        if (position + desc.frames <= first) { position += desc.frames; continue; }
        uint64_t localStart = first > position ? first - position : 0;
        std::ifstream in(desc.path, std::ios::binary);
        in.seekg((std::streamoff)(sizeof(Header) + localStart * all.size() * sizeof(float)));
        uint64_t left = desc.frames - localStart;
        while (left && emitted < count) {
            size_t n = (size_t)std::min<uint64_t>({left, count-emitted, 8192});
            buf.resize(n * all.size());
            if (!in.read(reinterpret_cast<char*>(buf.data()), (std::streamsize)(buf.size() * sizeof(float)))) throw std::runtime_error("Input read error");
            for (size_t i=0;i<n;++i) {
                if (!output.is_open()) open(first + emitted);
                output << ",," << currentCsvFrames;
                for (int p : positions) output << ',' << std::fixed << std::setprecision(6) << buf[i*all.size()+(size_t)p] * scale;
                output << '\n';
                ++currentCsvFrames; ++emitted;
                if (currentCsvFrames >= chunk) close();
            }
            left -= n;
        }
        position += desc.frames;
    }
    close();
    send("{\"type\":\"export_done\",\"files\":" + std::to_string(csvIndex) + ",\"frames\":" + std::to_string(emitted) + ",\"output\":" + quoted(utf8path(out)) + "}");
    return 0;
}
#include "replay_injector.h"
#include "playback_engine.h"

static int programMain(int argc, char** argv) {
    try {
        Args args(argc, argv);
        const auto mode = args.get("--mode", "record");
        if (mode == "record") return record(args);
        if (mode == "view") return record(args, true);
        if (mode == "export") return exportCsv(args);
        if (mode == "replay-injector") return replayInjector(args);
        if (mode == "playback") return playbackEngine(args);
        if (mode == "capabilities") {
            const std::string source = args.get("--source", "mock");
            const int mask = (int)args.integer("--mask", 3, 1, 15);
            std::vector<double> rates;
            std::string note;
            if (source == "mock") {
                rates = kMockRates;
                std::reverse(rates.begin(), rates.end());
                note = "模拟采集：采样连续性仅供软件测试";
            }
#ifdef _WIN32
            else if (source == "hantek") {
                HantekDevice dev;
                rates = dev.rateChoices(mask);
                note = "HT6004BX SDK 说明书时基表（无需连接设备）；NORMAL 触发窗口不保证无缝连续";
            }
#endif
            else throw std::runtime_error("Unknown device source or unsupported operating system");
            double recommended = rates.front(), distance = std::abs(recommended - 1000000.0);
            for (double r : rates) if (std::abs(r - 1000000.0) < distance) {
                recommended = r; distance = std::abs(r - 1000000.0);
            }
            std::ostringstream o;
            o << "{\"type\":\"capabilities\",\"source\":" << quoted(source)
              << ",\"channel_mask\":" << mask << ",\"rates_hz\":[";
            for (size_t i = 0; i < rates.size(); ++i) { if (i) o << ','; o << std::setprecision(12) << rates[i]; }
            o << "],\"recommended_hz\":" << recommended << ",\"note\":" << quoted(note) << "}";
            send(o.str());
            return 0;
        }
        if (mode == "probe") {
            #ifdef _WIN32
            constexpr bool sdkLinked = true;
#else
            constexpr bool sdkLinked = false;
#endif
            send("{\"type\":\"probe\",\"mock\":true,\"hantek_sdk_linked\":" + std::string(sdkLinked ? "true" : "false") + "}");
            return 0;
        }
        throw std::runtime_error("Unknown mode");
    } catch (const std::exception& e) { send(err(e.what())); return 1; }
}

#ifdef _WIN32
int wmain(int argc, wchar_t** wideArgv) {
    // MSVC's Unicode entry point preserves non-ASCII output directories and channel labels.
    std::vector<std::string> utf8;
    std::vector<char*> args;
    utf8.reserve((size_t)argc);
    for (int i = 0; i < argc; ++i) {
        int bytes = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wideArgv[i], -1, nullptr, 0, nullptr, nullptr);
        if (!bytes) { send(err("Invalid UTF-16 command argument")); return 1; }
        std::string value((size_t)bytes, '\0');
        if (!WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, wideArgv[i], -1, value.data(), bytes, nullptr, nullptr))
            return 1;
        value.resize((size_t)bytes-1);
        utf8.push_back(std::move(value));
    }
    for (auto& value : utf8) args.push_back(value.data());
    return programMain(argc, args.data());
}
#else
int main(int argc, char** argv) { return programMain(argc, argv); }
#endif