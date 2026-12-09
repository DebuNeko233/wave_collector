#pragma once
// Experimental HT6004BX SCAN/ROLL SDK probe. Not a gapless stream recorder.
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <vector>

inline double scanNominalHz(int timebase) {
    // SDK table: index 25 = 500 Sa/s, index 27 = 125 Sa/s.
    constexpr double rates[11]{500,250,125,50,25,12.5,5,2.5,1.25,0.5,0.25};
    if (timebase < 25 || timebase > 35)
        throw std::runtime_error("SDK stream probe timebase index must be 25..35");
    return rates[timebase - 25];
}
struct ScanCursor {
    static constexpr unsigned maxCapacity = 65536; // Product manual: memory depth up to 64K/channel.
    unsigned capacity = 4096;
    unsigned seen = 0;
    unsigned restarts = 0;
    explicit ScanCursor(unsigned frames = 4096) : capacity(frames) {
        if (frames < 4096 || frames > maxCapacity || (frames & (frames - 1)) != 0)
            throw std::runtime_error("SDK stream window must be 4096, 8192, 16384, 32768 or 65536");
    }
    unsigned advance(unsigned next) {
        if (next > capacity) throw std::runtime_error("SCAN SDK cursor exceeds allocated buffer");
        if (next < seen) throw std::runtime_error("SCAN SDK cursor rolled backward: possible data loss");
        const unsigned delta = next - seen;
        seen = next;
        return delta;
    }
    bool full() const { return seen == capacity; }
    void restart() {
        if (!full()) throw std::runtime_error("Unexpected SCAN restart before buffer complete");
        seen = 0;
        ++restarts;
    }
};
struct StreamDiagnostics {
    std::uint64_t samples = 0, reads = 0, emptyReads = 0, restarts = 0, overrunRisks = 0;
    double maxPollGapMs = 0;
    unsigned lastState = 0, lastAddress = 0, lastCursor = 0;
};
class StreamProbe {
public:
    virtual ~StreamProbe() = default;
    virtual double open(int mask, int timebase, bool roll, unsigned windowFrames) = 0;
    virtual std::size_t poll(std::vector<float>& samples) = 0;
    virtual StreamDiagnostics diagnostics() const = 0;
};
class MockStreamProbe final : public StreamProbe {
    ScanCursor cursor_;
    StreamDiagnostics diagnostics_;
    std::vector<int> selected_;
    Clock::time_point start_{}, last_{};
    double rate_ = 0;
    std::uint64_t emitted_ = 0;
    bool restartNext_ = false;
public:
    double open(int mask, int timebase, bool roll, unsigned windowFrames) override {
        if (roll && timebase < 27) throw std::runtime_error("ROLL requires timebase >= 27");
        selected_ = channelsFromMask(mask);
        cursor_ = ScanCursor(windowFrames);
        diagnostics_ = {};
        rate_ = scanNominalHz(timebase);
        start_ = last_ = Clock::now();
        emitted_ = 0;
        restartNext_ = false;
        return rate_;
    }
    std::size_t poll(std::vector<float>& out) override {
        out.clear();
        ++diagnostics_.reads;
        auto now = Clock::now();
        diagnostics_.maxPollGapMs = std::max(diagnostics_.maxPollGapMs,
            std::chrono::duration<double, std::milli>(now - last_).count());
        last_ = now;
        if (restartNext_) {
            cursor_.restart();
            ++diagnostics_.restarts;
            restartNext_ = false;
        }
        auto due = static_cast<std::uint64_t>(
            std::floor(std::chrono::duration<double>(now - start_).count() * rate_));
        if (due <= emitted_) { ++diagnostics_.emptyReads; return 0; }
        auto n = static_cast<unsigned>(std::min<std::uint64_t>(
            due - emitted_, cursor_.capacity - cursor_.seen));
        if (!n) { ++diagnostics_.emptyReads; return 0; }
        n = cursor_.advance(cursor_.seen + n);
        out.resize(static_cast<std::size_t>(n) * selected_.size());
        for (unsigned i = 0; i < n; ++i)
            for (std::size_t j = 0; j < selected_.size(); ++j)
                out[i * selected_.size() + j] = static_cast<float>(
                    std::sin((emitted_ + i) * 0.05 + selected_[j] * 0.35));
        emitted_ += n;
        diagnostics_.samples += n;
        diagnostics_.lastCursor = cursor_.seen;
        diagnostics_.lastAddress = cursor_.seen;
        diagnostics_.lastState = 0xC100;
        if (cursor_.full()) restartNext_ = true;
        return n;
    }
    StreamDiagnostics diagnostics() const override { return diagnostics_; }
};
inline void testScanCursor() {
    ScanCursor cursor;
    if (cursor.advance(0) != 0 || cursor.advance(40) != 40 ||
        cursor.advance(105) != 65 || cursor.advance(4096) != 3991 ||
        !cursor.full()) throw std::runtime_error("Cursor monotonicity test failed");
    cursor.restart();
    if (cursor.restarts != 1 || cursor.advance(18) != 18)
        throw std::runtime_error("Cursor restart test failed");
    bool caught = false;
    try { cursor.advance(17); } catch (const std::runtime_error&) { caught = true; }
    if (!caught) throw std::runtime_error("Cursor rollback not detected");
    caught = false;
    try { cursor.advance(4097); } catch (const std::runtime_error&) { caught = true; }
    if (!caught) throw std::runtime_error("Cursor buffer overflow not detected");
    if (scanNominalHz(25) != 500 || scanNominalHz(27) != 125 ||
        scanNominalHz(35) != 0.25) throw std::runtime_error("SCAN timebase test failed");
    ScanCursor larger(65536);
    if (larger.advance(4096) != 4096 || larger.advance(12000) != 7904 || larger.full())
        throw std::runtime_error("64K SDK window cursor test failed");
    bool invalidSize = false;
    try { ScanCursor invalid(10000); } catch (const std::runtime_error&) { invalidSize = true; }
    if (!invalidSize) throw std::runtime_error("Invalid SDK buffer length was accepted");
}
#ifdef _WIN32
#include "HTHardDll.h"
class HantekScanProbe final : public StreamProbe {
    WORD device_ = 0;
    WORD mode_ = YT_SCAN;
    CONTROLDATA control_{};
    RELAYCONTROL relay_{};
    std::array<std::vector<WORD>, 4> raw_{};
    std::vector<int> selected_;
    ScanCursor cursor_;
    StreamDiagnostics diagnostics_;
    Clock::time_point lastPoll_{};
    double rate_ = 0;
    bool ready_ = false;
    bool restartNext_ = false;
    static void ok(WORD result, const char* name) {
        if (!result) throw std::runtime_error(std::string("HT6004BX SDK SCAN/ROLL failed: ") + name);
    }
    void startWindow() {
        // Vendor VCDSODoc::CollectData: bit 0 = AUTO, bit 1 = ROLL.
        ok(dsoHTStartCollectData(device_, mode_ == YT_ROLL ? 0x03 : 0x01),
           "dsoHTStartCollectData");
        control_.nLastAddress = 0;
        control_.nAlreadyReadLen = 0;
    }
public:
    ~HantekScanProbe() override {
        // Vendor start control bit2 stops acquisition.
        if (ready_) (void)dsoHTStartCollectData(device_, 0x04);
    }
    double open(int mask, int timebase, bool roll, unsigned windowFrames) override {
        selected_ = channelsFromMask(mask);
        if (roll && timebase < 27) throw std::runtime_error("ROLL requires timebase >= 27");
        auto nominal = scanNominalHz(timebase);
        bool connected = false;
        for (WORD i = 0; i < 32; ++i)
            if (dsoHTDeviceConnect(i)) { device_ = i; connected = true; break; }
        if (!connected) throw std::runtime_error("No HT6004BX detected");
        mode_ = roll ? YT_ROLL : YT_SCAN;
        control_ = {};
        relay_ = {};
        cursor_ = ScanCursor(windowFrames);
        diagnostics_ = {};
        ready_ = false;
        restartNext_ = false;
        control_.nCHSet = static_cast<WORD>(mask);
        control_.nTimeDIV = static_cast<WORD>(timebase);
        control_.nTriggerSource = static_cast<WORD>(selected_.front());
        control_.nHTriggerPos = 0;
        control_.nVTriggerPos = 128;
        control_.nTriggerSlope = RISE;
        control_.nBufferLen = cursor_.capacity;
        control_.nReadDataLen = cursor_.capacity;
        relay_.nTrigSource = control_.nTriggerSource;
        for (int ch = 0; ch < 4; ++ch) {
            relay_.bCHEnable[ch] = static_cast<WORD>((mask >> ch) & 1);
            relay_.nCHVoltDIV[ch] = 7;
            relay_.nCHCoupling[ch] = DC;
            relay_.bCHBWLimit[ch] = 0;
            raw_[ch].assign(cursor_.capacity, 0);
        }
        ok(dsoInitHard(device_), "dsoInitHard");
        ok(dsoHTADCCHModGain(device_, 4), "dsoHTADCCHModGain");
        ok(dsoHTSetSampleRate(device_, mode_, &relay_, &control_), "dsoHTSetSampleRate");
        ok(dsoHTSetCHAndTrigger(device_, &relay_, control_.nTimeDIV), "dsoHTSetCHAndTrigger");
        ok(dsoHTSetRamAndTrigerControl(device_, control_.nTimeDIV, control_.nCHSet,
                                       control_.nTriggerSource, 0), "dsoHTSetRamAndTrigerControl");
        for (int ch : selected_) ok(dsoHTSetCHPos(device_, 7, 128, static_cast<WORD>(ch), 4), "dsoHTSetCHPos");
        ok(dsoHTSetVTriggerLevel(device_, 128, 4), "dsoHTSetVTriggerLevel");
        ok(dsoHTSetTrigerMode(device_, EDGE, RISE, DC), "dsoHTSetTrigerMode");
        rate_ = static_cast<double>(dsoGetSampleRate(device_));
        if (!std::isfinite(rate_) || rate_ <= 0 ||
            std::abs(rate_ - nominal) > std::max(.05, nominal * .02))
            throw std::runtime_error("SDK SCAN/ROLL applied rate invalid or unexpected");
        startWindow();
        ready_ = true;
        lastPoll_ = Clock::now();
        return rate_;
    }
    std::size_t poll(std::vector<float>& out) override {
        if (!ready_) throw std::runtime_error("SCAN/ROLL probe not initialized");
        out.clear();
        ++diagnostics_.reads;
        const auto now = Clock::now();
        const auto gapMs = std::chrono::duration<double,std::milli>(now - lastPoll_).count();
        diagnostics_.maxPollGapMs = std::max(diagnostics_.maxPollGapMs, gapMs);
        if (gapMs > 1000.0 * cursor_.capacity / rate_) ++diagnostics_.overrunRisks;
        lastPoll_ = now;
        if (restartNext_) {
            cursor_.restart();
            ++diagnostics_.restarts;
            startWindow();
            restartNext_ = false;
            diagnostics_.lastCursor = 0;
            return 0;
        }
        const WORD state = dsoHTGetState(device_);
        diagnostics_.lastState = state;
        // The vendor SCAN demo requires prefill state >= 3; ROLL has a different state.
        if (mode_ == YT_SCAN && ((state >> 8) & 0x0f) < 3) {
            ++diagnostics_.emptyReads;
            return 0;
        }
        const WORD received = mode_ == YT_SCAN
            ? dsoHTGetScanData(device_, raw_[0].data(), raw_[1].data(),
                               raw_[2].data(), raw_[3].data(), &control_)
            : dsoHTGetRollData(device_, raw_[0].data(), raw_[1].data(),
                               raw_[2].data(), raw_[3].data(), &control_);
        diagnostics_.lastAddress = control_.nLastAddress;
        if (!received) { ++diagnostics_.emptyReads; return 0; }
        const auto n = cursor_.advance(control_.nAlreadyReadLen);
        diagnostics_.lastCursor = cursor_.seen;
        if (!n) { ++diagnostics_.emptyReads; return 0; }
        out.resize(static_cast<std::size_t>(n) * selected_.size());
        // Hantek SDK Chinese manual: (ADC - vertical position) * V/div / 32.
        constexpr float scale = 0.5f / 32.0f; // nominal; not calibrated
        for (unsigned i = 0; i < n; ++i)
            for (std::size_t j = 0; j < selected_.size(); ++j)
                out[i * selected_.size() + j] =
                    (static_cast<float>(raw_[selected_[j]][i]) - 128.0f) * scale;
        diagnostics_.samples += n;
        if (cursor_.full()) restartNext_ = true;
        return n;
    }
    StreamDiagnostics diagnostics() const override { return diagnostics_; }
};
#endif
