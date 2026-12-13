#pragma once
#include <string>
#include <utility>

// Incoming snapshots can arrive in bursts. Only the LVGL timer advances the cursor.
struct QiSubtitle {
    static constexpr unsigned columns = 20;
    std::string role, text;
    size_t cursor = 0, start = 0;
    unsigned count = 0;
    bool done = false, replay = false;

    // The gateway transmits a sliding window of the latest 480 characters.
    // Match its prefix to the buffered suffix, retaining the earlier pages.
    void mergeWindow(const char* speaker, std::string& value) const {
        if (role != speaker || done || value.size() < 480 || text.size() < 480 ||
            value.compare(0, text.size(), text) == 0) return;
        unsigned chars = 0;
        for (unsigned char c : value) if ((c & 0xc0) != 0x80) ++chars;
        if (chars != 480) return;
        size_t i = text.size() > value.size() ? text.size() - value.size() : 0;
        while (i + 12 <= text.size()) {
            if (text.compare(i, std::string::npos, value, 0, text.size() - i) == 0) {
                value.insert(0, text, 0, i);
                return;
            }
            ++i;
        }
    }

    void receive(const char* speaker, std::string value) {
        if (role == speaker && text == value) return;
        if (role != speaker || replay || value.compare(0, text.size(), text) != 0) {
            cursor = start = count = 0;
        }
        role = speaker;
        text = std::move(value);
        done = role != "assistant";
        replay = false;
        if (role == "system") cursor = text.size();
    }

    bool advance() {
        if (cursor >= text.size()) return false;
        if (count == columns) {
            start = cursor;
            count = 0;
        }
        do { ++cursor; }
        while (cursor < text.size() && (text[cursor] & 0xc0) == 0x80);
        ++count;
        return true;
    }
    std::string page() const { return text.substr(start, cursor - start); }
    bool canReplay() const { return done && cursor == text.size() && !text.empty(); }
};
