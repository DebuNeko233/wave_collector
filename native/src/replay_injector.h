#pragma once
// Replay CRT input from .zwraw/session or simple X/Y/TTL CSV.
// Must be included by main.cpp after inspect(), preview(), Args and Block.
// Never alters the originals or infers missing TTL polarity/timestamps.
#include <set>

struct CsvReplayLayout {
    std::vector<int> physical;
    std::vector<int> column;
    int indexColumn = -1;
    int timeColumn = -1;
    int metaKeyColumn = -1;
    int metaValueColumn = -1;
    double sampleRateHz = 0;
    double unitScale = 1;
    std::uint64_t count = 0;
    bool trajectoryLinks = true;
};
static std::vector<std::string> csvCells(const std::string& line) {
    std::vector<std::string> cells;
    std::string item;
    std::stringstream ss(line);
    while (std::getline(ss, item, ',')) {
        const auto first = item.find_first_not_of(" \t\r\n");
        if (first == std::string::npos) { cells.emplace_back(); continue; }
        const auto last = item.find_last_not_of(" \t\r\n");
        cells.push_back(item.substr(first, last - first + 1));
    }
    return cells;
}
static int csvChannel(const std::string& label) {
    if (label == "X1" || label == "CH1" || label == "CH1_V" || label == "X_V") return 0;
    if (label == "Y1" || label == "CH2" || label == "CH2_V" || label == "Y_V") return 1;
    if (label == "X2" || label == "CH3" || label == "CH3_V" || label == "TTL" || label == "TTLB") return 2;
    if (label == "Y2" || label == "CH4" || label == "CH4_V") return 3;
    return -1;
}
static double parseReplayNumber(const std::string& input, const char* name) {
    if (input.empty()) throw std::runtime_error(std::string("Missing CSV ") + name);
    std::size_t consumed = 0;
    double val = 0;
    try { val = std::stod(input, &consumed); }
    catch (...) { throw std::runtime_error(std::string("Invalid CSV ") + name); }
    if (consumed != input.size() || !std::isfinite(val))
        throw std::runtime_error(std::string("Invalid or nonfinite CSV ") + name);
    return val;
}
static CsvReplayLayout describeCsv(const fs::path& path) {
    std::ifstream in(path);
    if (!in) throw std::runtime_error("Cannot open CRT CSV input");
    std::string headerLine;
    if (!std::getline(in, headerLine)) throw std::runtime_error("Empty CRT CSV file");
    if (headerLine.rfind("\xEF\xBB\xBF", 0) == 0) headerLine.erase(0, 3);
    const auto header = csvCells(headerLine);
    CsvReplayLayout schema;
    std::set<int> seen;
    for (int i = 0; i < static_cast<int>(header.size()); ++i) {
        if (header[i] == "sample_index") schema.indexColumn = i;
        else if (header[i] == "timestamp_s") schema.timeColumn = i;
        else if (header[i] == "meta_key") schema.metaKeyColumn = i;
        else if (header[i] == "meta_value") schema.metaValueColumn = i;
        const int ch = csvChannel(header[i]);
        if (ch < 0) continue;
        if (!seen.insert(ch).second) throw std::runtime_error("Duplicate physical ADC channel in CSV");
        schema.physical.push_back(ch);
        schema.column.push_back(i);
    }
    if (schema.physical.size() < 2 ||
        (schema.indexColumn < 0 && schema.timeColumn < 0))
        throw std::runtime_error("CRT CSV needs time/index and at least two X/Y channels");
    double previousIndex = -std::numeric_limits<double>::infinity();
    double firstTime = 0, secondTime = 0;
    double interval = 0;
    bool haveFirstTime = false, haveSecondTime = false;
    std::string line;
    while (std::getline(in, line)) {
        if (line.empty()) continue;
        auto cells = csvCells(line);
        if (schema.metaKeyColumn >= 0 && schema.metaValueColumn >= 0 &&
            static_cast<int>(cells.size()) > schema.metaValueColumn &&
            !cells[schema.metaKeyColumn].empty()) {
            const auto& key = cells[schema.metaKeyColumn];
            if (key == "sample_rate_hz")
                schema.sampleRateHz = parseReplayNumber(cells[schema.metaValueColumn], "sample rate");
            else if (key == "amplitude_unit") {
                if (cells[schema.metaValueColumn] == "mV") schema.unitScale = .001;
                else if (cells[schema.metaValueColumn] != "V")
                    throw std::runtime_error("CSV amplitude unit must be V or mV");
            }
            continue;
        }
        const int column = schema.timeColumn >= 0 ? schema.timeColumn : schema.indexColumn;
        if (column >= static_cast<int>(cells.size()) || cells[column].empty()) continue;
        const double index = parseReplayNumber(cells[column], "timestamp/sample_index");
        if (index <= previousIndex) throw std::runtime_error("CRT CSV timestamps/sample indices are not strictly increasing");
        if (std::isfinite(previousIndex)) {
            const double delta = index - previousIndex;
            if (schema.timeColumn >= 0) {
                if (interval == 0) interval = delta;
                else if (std::abs(delta - interval) > std::max(1e-12, interval * .05))
                    schema.trajectoryLinks = false;
            } else if (delta != 1) schema.trajectoryLinks = false;
        }
        previousIndex = index;
        for (int c : schema.column) {
            if (c >= static_cast<int>(cells.size())) throw std::runtime_error("Truncated CRT CSV row");
            (void)parseReplayNumber(cells[c], "voltage");
        }
        if (schema.timeColumn >= 0) {
            if (!haveFirstTime) { firstTime = index; haveFirstTime = true; }
            else if (!haveSecondTime) { secondTime = index; haveSecondTime = true; }
        }
        ++schema.count;
    }
    if (!schema.count) throw std::runtime_error("CRT CSV has no valid samples");
    if (schema.sampleRateHz <= 0 && haveSecondTime) {
        const double dt = secondTime - firstTime;
        if (dt <= 0) throw std::runtime_error("CRT CSV timestamp interval invalid");
        schema.sampleRateHz = 1.0 / dt;
    }
    if (!std::isfinite(schema.sampleRateHz) || schema.sampleRateHz <= 0)
        throw std::runtime_error("CSV sample rate unknown; provide timestamp_s or sample_rate_hz metadata");
    return schema;
}
static void emitReplayStart(double rate, int mask, std::uint64_t frames,
                            int ttlChannel, const std::string& source, bool densityEnabled) {
    std::ostringstream o;
    o << "{\"type\":\"replay_started\",\"source\":" << quoted(source)
      << ",\"channel_mask\":" << mask << ",\"rate\":" << std::setprecision(14) << rate
      << ",\"total_frames\":" << frames
      << ",\"ttl_present\":" << ((mask & (1 << ttlChannel)) ? "true" : "false")
      << ",\"crt_density_active\":" << (densityEnabled ? "true" : "false")
      << ",\"hardware_continuity_verified\":false}";
    send(o.str());
}
static void emitReplayDone(std::uint64_t total, std::uint64_t sampled, std::uint64_t packets) {
    send("{\"type\":\"replay_done\",\"total_frames\":" + std::to_string(total) +
         ",\"displayed_frames\":" + std::to_string(sampled) +
         ",\"packets\":" + std::to_string(packets) +
         ",\"display_decimated\":true}");
}
static int replayInjector(const Args& args) {
    const CrtConfig crt = crtConfiguration(args);
    const auto input = fromUtf8(args.get("--input"));
    if (input.empty()) throw std::runtime_error("--input is required for CRT replay");
    const int ttlChannel = static_cast<int>(args.integer("--display-ttl-channel", 2, 0, 3));
    const int ttlDelay = static_cast<int>(args.integer("--display-ttl-delay", 0, -2048, 2048));
    const std::uint64_t maxPackets = static_cast<std::uint64_t>(
        args.integer("--max-packets", 120, 1, 300));
    constexpr std::uint64_t blockFrames = 8192;
    std::uint64_t packets = 0, displayed = 0;
    const auto emit = [&](const Block& b, int mask, double rate) {
        if (packets >= maxPackets) return;
        preview(b, mask, rate, ttlChannel, ttlDelay);
        displayed += b.frames;
        ++packets;
        // Backpressure for Electron IPC; replay is bounded and non-blocking to capture.
        std::this_thread::sleep_for(std::chrono::milliseconds(12));
    };
    if (input.extension() == ".csv") {
        const auto schema = describeCsv(input);
        int mask = 0;
        for (int ch : schema.physical) mask |= 1 << ch;
        // CSV headers may be in arbitrary order; block payload must be ascending channel order.
        auto sorted = channelsFromMask(mask);
        std::vector<int> colForChannel;
        for (int ch : sorted) {
            auto it = std::find(schema.physical.begin(), schema.physical.end(), ch);
            colForChannel.push_back(schema.column[static_cast<std::size_t>(it - schema.physical.begin())]);
        }
        emitReplayStart(schema.sampleRateHz, mask, schema.count, ttlChannel, "csv", crt.enabled);
        std::unique_ptr<CrtDensity> density;
        if (crt.enabled) density = std::make_unique<CrtDensity>(crt, mask, schema.sampleRateHz);
        std::ifstream in(input);
        std::string line;
        std::getline(in, line);
        std::uint64_t row = 0;
        std::uint64_t blockIndex = 0;
        const auto blocks = (schema.count + blockFrames - 1) / blockFrames;
        const auto chooseEvery = std::max<std::uint64_t>(1, (blocks + maxPackets - 1) / maxPackets);
        Block b;
        while (std::getline(in, line)) {
            if (line.empty()) continue;
            const auto cells = csvCells(line);
            if (schema.metaKeyColumn >= 0 &&
                schema.metaKeyColumn < static_cast<int>(cells.size()) &&
                !cells[schema.metaKeyColumn].empty()) continue;
            const int indexCol = schema.timeColumn >= 0 ? schema.timeColumn : schema.indexColumn;
            if (indexCol >= static_cast<int>(cells.size()) || cells[indexCol].empty()) continue;
            if (row % blockFrames == 0) {
                b = {};
                b.start = row;
                b.trajectoryLinks = schema.trajectoryLinks && schema.metaKeyColumn < 0;
                b.approximateLinks = !b.trajectoryLinks && schema.trajectoryLinks;
                blockIndex = row / blockFrames;
            }
            if (density || blockIndex % chooseEvery == 0) {
                for (int c : colForChannel)
                    b.data.push_back(static_cast<float>(
                        parseReplayNumber(cells[c], "voltage") * schema.unitScale));
                ++b.frames;
            }
            ++row;
            if (row % blockFrames == 0 || row == schema.count) {
                if (density && b.frames) density->add(b);
                if (b.frames && blockIndex % chooseEvery == 0) {
                    emit(b, mask, schema.sampleRateHz);
                    if (density) send(density->packet());
                }
            }
        }
        if (row != schema.count) throw std::runtime_error("CSV changed while replaying");
        if (density) send(density->packet(true));
        emitReplayDone(schema.count, displayed, packets);
        return 0;
    }
    const auto files = inspect(input);
    const auto mask = static_cast<int>(files.front().h.channelMask);
    const auto rate = files.front().h.sampleRateHz;
    std::uint64_t total = 0;
    for (const auto& file : files) total += file.frames;
    std::uint64_t blocks = 0;
    for (const auto& file : files) blocks += (file.frames + blockFrames - 1) / blockFrames;
    const auto chooseEvery = std::max<std::uint64_t>(1, (blocks + maxPackets - 1) / maxPackets);
    emitReplayStart(rate, mask, total, ttlChannel, "zwraw", crt.enabled);
    std::unique_ptr<CrtDensity> density;
    if (crt.enabled) density = std::make_unique<CrtDensity>(crt, mask, rate);
    std::uint64_t index = 0, blockIndex = 0;
    for (const auto& file : files) {
        std::ifstream in(file.path, std::ios::binary);
        if (!in) throw std::runtime_error("Cannot read CRT .zwraw segment");
        for (std::uint64_t pos = 0; pos < file.frames; pos += blockFrames, ++blockIndex) {
            const auto count = static_cast<std::size_t>(
                std::min<std::uint64_t>(blockFrames, file.frames - pos));
            if (density || blockIndex % chooseEvery == 0) {
                Block b;
                b.start = index + pos;
                // zwraw-v1 lacks independent hardware trigger boundaries.
                b.trajectoryLinks = false;
                b.approximateLinks = true;
                b.frames = count;
                b.data.resize(count * files.front().h.channelCount);
                in.seekg(static_cast<std::streamoff>(
                    sizeof(Header) + pos * static_cast<std::uint64_t>(file.h.channelCount) * sizeof(float)));
                if (!in.read(reinterpret_cast<char*>(b.data.data()),
                             static_cast<std::streamsize>(b.data.size() * sizeof(float))))
                    throw std::runtime_error("CRT replay file read failed");
                if (density) density->add(b);
                if (blockIndex % chooseEvery == 0) {
                    emit(b, mask, rate);
                    if (density) send(density->packet());
                }
            }
        }
        index += file.frames;
    }
    if (density) send(density->packet(true));
    emitReplayDone(total, displayed, packets);
    return 0;
}
