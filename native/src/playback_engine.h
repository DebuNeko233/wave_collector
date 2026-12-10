#pragma once
// Persistent, pull-driven playback. The GUI requests one bounded view window
// at a time, so scrubbing cannot queue unbounded raw data or snapshots.
class PlaybackInput {
    static constexpr uint64_t chunk = 8192, csvStride = 4096;
    std::vector<FileDescriptor> files_;
    CsvReplayLayout csv_{};
    std::vector<std::streamoff> checkpoints_;
    std::vector<int> csvColumns_;
    std::ifstream csvFile_, rawFile_, indexFile_;
    size_t rawOpen_ = std::numeric_limits<size_t>::max();
    uint64_t indexCount_ = 0, base_ = 0;
    bool isCsv_ = false, indexed_ = false;
    CaptureIndexEntry entry(uint64_t n) {
        if (n >= indexCount_) throw std::runtime_error("Capture index out of range");
        indexFile_.clear();
        indexFile_.seekg(static_cast<std::streamoff>(8 + n * sizeof(CaptureIndexEntry)));
        CaptureIndexEntry e{};
        if (!indexFile_.read(reinterpret_cast<char*>(&e), sizeof(e)) || !e.frames ||
            e.frames > total || e.start < base_ || e.start - base_ > total - e.frames)
            throw std::runtime_error("Invalid capture window index");
        return e;
    }
    uint64_t findEntry(uint64_t absolute) {
        uint64_t lo = 0, hi = indexCount_;
        while (lo < hi) {
            const auto mid = lo + (hi - lo) / 2;
            if (entry(mid).start <= absolute) lo = mid + 1;
            else hi = mid;
        }
        if (!lo) throw std::runtime_error("Missing capture window");
        const auto e = entry(lo - 1);
        if (absolute - e.start >= e.frames) throw std::runtime_error("Gap in capture window index");
        return lo - 1;
    }
    bool csvDataRow(const std::vector<std::string>& cells) const {
        if (csv_.metaKeyColumn >= 0 && csv_.metaKeyColumn < static_cast<int>(cells.size()) &&
            !cells[csv_.metaKeyColumn].empty()) return false;
        const int col = csv_.timeColumn >= 0 ? csv_.timeColumn : csv_.indexColumn;
        return col >= 0 && col < static_cast<int>(cells.size()) && !cells[col].empty();
    }
public:
    uint64_t total = 0, bytes = 0;
    double rate = 0;
    int mask = 0;
    explicit PlaybackInput(const fs::path& path) {
        isCsv_ = fs::is_regular_file(path) && path.extension() == ".csv";
        if (isCsv_) {
            csv_ = describeCsv(path);
            total = csv_.count; rate = csv_.sampleRateHz; bytes = fs::file_size(path);
            for (int c : csv_.physical) mask |= 1 << c;
            for (int ch : channelsFromMask(mask)) {
                const auto it = std::find(csv_.physical.begin(), csv_.physical.end(), ch);
                csvColumns_.push_back(csv_.column[static_cast<size_t>(it - csv_.physical.begin())]);
            }
            csvFile_.open(path);
            if (!csvFile_) throw std::runtime_error("Cannot open CSV playback");
            std::string line;
            std::getline(csvFile_, line);
            uint64_t row = 0;
            for (;;) {
                const auto pos = csvFile_.tellg();
                if (!std::getline(csvFile_, line)) break;
                if (!csvDataRow(csvCells(line))) continue;
                if (row % csvStride == 0) checkpoints_.push_back(static_cast<std::streamoff>(pos));
                ++row;
            }
            if (row != total) throw std::runtime_error("CSV changed during indexing");
        } else {
            files_ = inspect(path);
            base_ = files_.front().h.startIndex;
            mask = static_cast<int>(files_.front().h.channelMask);
            rate = files_.front().h.sampleRateHz;
            for (const auto& f : files_) { total += f.frames; bytes += fs::file_size(f.path); }
            // Only a complete matching session may establish actual capture block boundaries.
            const auto ix = path / "capture_index.bin";
            if (fs::is_directory(path) && fs::is_regular_file(ix)) {
                const auto n = fs::file_size(ix);
                if (n < 8 + sizeof(CaptureIndexEntry) || (n - 8) % sizeof(CaptureIndexEntry))
                    throw std::runtime_error("Incomplete capture window index");
                indexCount_ = (n - 8) / sizeof(CaptureIndexEntry);
                indexFile_.open(ix, std::ios::binary);
                char magic[8]{};
                if (!indexFile_.read(magic, 8) || std::memcmp(magic, kCaptureIndexMagic, 8))
                    throw std::runtime_error("Invalid capture index format");
                const auto first = entry(0), last = entry(indexCount_ - 1);
                if (first.start != base_ || last.start - base_ + last.frames != total)
                    throw std::runtime_error("Capture index does not cover the recording");
                indexed_ = true;
            }
        }
        if (!total || total > 9007199254740991ULL || !std::isfinite(rate) || rate <= 0)
            throw std::runtime_error("Invalid playback length/rate");
    }
    bool linked() const { return indexed_ || (isCsv_ && csv_.trajectoryLinks && csv_.metaKeyColumn < 0); }
    size_t segments() const { return isCsv_ ? 1 : files_.size(); }
    std::string source() const { return isCsv_ ? "csv" : "zwraw"; }
    bool hasCaptureIndex() const { return indexed_; }

    template<class Consumer> void read(uint64_t first, uint64_t count, Consumer consume) {
        const auto stride = channelsFromMask(mask).size();
        if (first > total || count > total - first || count > 1000000)
            throw std::runtime_error("Playback window exceeds bounds");
        const auto end = first + count;
        if (isCsv_) {
            const auto checkpoint = first / csvStride;
            csvFile_.clear();
            csvFile_.seekg(checkpoints_.at(static_cast<size_t>(checkpoint)));
            uint64_t row = checkpoint * csvStride;
            Block block;
            block.start = first;
            block.trajectoryLinks = linked();
            block.approximateLinks = !linked() && csv_.trajectoryLinks;
            std::string line;
            while (row < end && std::getline(csvFile_, line)) {
                const auto cells = csvCells(line);
                if (!csvDataRow(cells)) continue;
                if (row++ < first) continue;
                for (int col : csvColumns_)
                    block.data.push_back(static_cast<float>(parseReplayNumber(cells.at(col), "voltage") * csv_.unitScale));
                ++block.frames;
                if (block.frames == chunk || row == end) {
                    consume(block);
                    block.start = row; block.frames = 0; block.data.clear();
                }
            }
            if (row != end) throw std::runtime_error("CSV playback read failed");
            return;
        }
        uint64_t pos = first;
        uint64_t ix = indexed_ ? findEntry(base_ + pos) : 0;
        CaptureIndexEntry window{};
        if (indexed_) window = entry(ix);
        while (pos < end) {
            const auto absolute = base_ + pos;
            auto it = std::upper_bound(files_.begin(), files_.end(), absolute,
                [](uint64_t value, const FileDescriptor& f){return value < f.h.startIndex;});
            if (it == files_.begin()) throw std::runtime_error("Playback segment missing");
            --it;
            const auto seg = static_cast<size_t>(it - files_.begin());
            const auto offset = absolute - it->h.startIndex;
            uint64_t n = std::min({chunk, end - pos, it->frames - offset});
            if (indexed_) {
                if (absolute == window.start + window.frames) {
                    window = entry(++ix);
                    if (window.start != absolute) throw std::runtime_error("Capture index gap/overlap");
                }
                if (absolute < window.start || absolute - window.start >= window.frames)
                    throw std::runtime_error("Capture index mismatch");
                n = std::min(n, window.start + window.frames - absolute);
            }
            if (!n) throw std::runtime_error("Empty playback block");
            if (rawOpen_ != seg) {
                rawFile_.close(); rawFile_.clear();
                rawFile_.open(it->path, std::ios::binary);
                rawOpen_ = seg;
            }
            Block b;
            b.start = pos; b.frames = static_cast<size_t>(n); b.trajectoryLinks = indexed_; b.approximateLinks = !indexed_;
            b.data.resize(static_cast<size_t>(n) * stride);
            rawFile_.clear();
            rawFile_.seekg(static_cast<std::streamoff>(sizeof(Header) + offset * stride * sizeof(float)));
            if (!rawFile_.read(reinterpret_cast<char*>(b.data.data()),
                static_cast<std::streamsize>(b.data.size() * sizeof(float))))
                throw std::runtime_error("Raw playback read failed");
            consume(b);
            pos += n;
        }
    }
};
static int playbackEngine(const Args& initial) {
    PlaybackInput source(fromUtf8(initial.get("--input")));
    send("{\"type\":\"play_open\",\"total_frames\":" + std::to_string(source.total) +
        ",\"rate\":" + std::to_string(source.rate) + ",\"channel_mask\":" + std::to_string(source.mask) +
        ",\"segments\":" + std::to_string(source.segments()) + ",\"bytes\":" + std::to_string(source.bytes) +
        ",\"source\":" + quoted(source.source()) + ",\"capture_index\":" +
        (source.hasCaptureIndex() ? "true" : "false") + ",\"trajectory_links\":" +
        (source.linked() ? "true" : "false") + "}");
    std::unique_ptr<CrtDensity> density;
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line == "close") break;
        try {
            if (line.rfind("frame ", 0) != 0 || line.size() > 8192)
                throw std::runtime_error("Invalid playback command");
            std::istringstream stream(line.substr(6));
            std::vector<std::string> values{"zw_acq"};
            std::string token;
            while (stream >> token) {
                values.push_back(token);
                if (values.size() > 100) throw std::runtime_error("Playback command too long");
            }
            std::vector<char*> argv;
            for (auto& v : values) argv.push_back(v.data());
            Args args(static_cast<int>(argv.size()), argv.data());
            const auto pos = static_cast<uint64_t>(args.integer("--play-position", 0, 0, static_cast<int64_t>(source.total - 1)));
            const auto requested = static_cast<uint64_t>(args.integer("--play-count", 100000, 1, 1000000));
            const auto count = std::min(requested, pos + 1);
            const auto first = pos + 1 - count;
            auto c = crtConfiguration(args);
            if (c.enabled) {
                if (c.window == "legacy") throw std::runtime_error("Playback requires a retained CRT window");
                if (!source.linked() && c.gate != "raw" && c.delay != 0)
                    throw std::runtime_error("TTL delay requires known capture window boundaries");
                if (density) density->resetReplayWindow();
                if (!density || !density->reconfigure(c))
                    density = std::make_unique<CrtDensity>(c, source.mask, source.rate);
                source.read(first, count, [&](const Block& b){ density->add(b); });
                send(density->packet(true));
            } else {
                // Exact min/max over every sample in this bounded view. No inter-window
                // connecting lines are reconstructed from an unknown trigger boundary.
                const auto channels = channelsFromMask(source.mask).size();
                const size_t bins = static_cast<size_t>(std::min<uint64_t>(600, count));
                std::vector<std::vector<std::array<float,2>>> envelope(channels,
                    std::vector<std::array<float,2>>(bins, {std::numeric_limits<float>::infinity(),
                        -std::numeric_limits<float>::infinity()}));
                source.read(first, count, [&](const Block& b){
                    for (size_t i = 0; i < b.frames; ++i) {
                        const auto k = static_cast<size_t>((b.start + i - first) * bins / count);
                        for (size_t j = 0; j < channels; ++j) {
                            const auto v = b.data[i * channels + j];
                            if (!std::isfinite(v)) continue;
                            auto& e = envelope[j][k];
                            e[0] = std::min(e[0], v); e[1] = std::max(e[1], v);
                        }
                    }
                });
                std::ostringstream out;
                out << "{\"type\":\"play_envelope\",\"data\":[";
                for (size_t j=0;j<channels;++j) {
                    if (j) out << ',';
                    out << '[';
                    for (size_t k=0;k<bins;++k) {
                        if(k) out << ',';
                        const auto& e = envelope[j][k];
                        if (std::isfinite(e[0])) out << '[' << std::setprecision(9) << e[0] << ',' << e[1] << ']';
                        else out << "null";
                    }
                    out << ']';
                }
                send(out.str() + "]}");
            }
            send("{\"type\":\"play_frame\",\"position\":" + std::to_string(pos) +
                ",\"start_index\":" + std::to_string(first) + ",\"frames\":" + std::to_string(count) + "}");
        } catch (const std::exception& ex) {
            send("{\"type\":\"play_error\",\"message\":" + quoted(ex.what()) + "}");
        }
    }
    return 0;
}
