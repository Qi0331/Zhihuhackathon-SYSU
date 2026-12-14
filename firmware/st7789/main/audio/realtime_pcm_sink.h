#pragma once

#include <driver/i2s_common.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <freertos/task.h>
#include <atomic>
#include <functional>

// Owns TX DMA refill in the Qi MOSS build. Receipts are issued from DMA EOF,
// never from socket receipt or i2s_channel_write() returning. No heap in ISR.
class RealtimePcmSink {
public:
    static constexpr size_t kSamples = 120;  // 5 ms at 24 kHz
    struct Receipt {
        uint32_t epoch = 0;
        uint32_t frame = 0;
        uint32_t samples = 0;
        bool stopped = false;
        bool failed = false;
    };
    using Callback = std::function<void(const Receipt&)>;

    RealtimePcmSink();
    ~RealtimePcmSink();
    void Attach(i2s_chan_handle_t channel);
    void SetCallback(Callback cb) { callback_ = std::move(cb); }
    bool Write(const int16_t* pcm, size_t samples, uint32_t epoch = 0, uint32_t frame = 0);
    void Begin(uint32_t epoch);
    void Stop(uint32_t epoch, bool report = true);
    void BeforeReconfigure();
    void AfterReconfigure();

private:
    struct BlockInfo {
        uint32_t epoch = 0, frame = 0, generation = 0;
        uint16_t samples = 0;
        bool final = false;
    };
    struct Block : BlockInfo {
        int16_t pcm[kSamples] = {};
    };
    struct Dma {
        void* buffer = nullptr;
        size_t size = 0;
        BlockInfo block;
    };
    struct Event {
        BlockInfo block;
        bool stop = false, reset = false, failed = false;
    };
    static bool OnSent(i2s_chan_handle_t, i2s_event_data_t*, void*);
    void ReceiptTask();
    void Flush(uint32_t epoch, bool report, bool reset);
    portMUX_TYPE mux_ = portMUX_INITIALIZER_UNLOCKED;
    QueueHandle_t blocks_ = nullptr, events_ = nullptr;
    TaskHandle_t task_ = nullptr;
    i2s_chan_handle_t channel_ = nullptr;
    Dma dma_[6];
    uint32_t epoch_ = 0, generation_ = 1;
    // All counters below are protected by mux_. One DMA period is 5 ms.
    unsigned priming_ = 0, gap_ = 0, gap_count_ = 0, missing_ = 0, played_ = 0;
    bool reconfiguring_ = false;
    std::atomic<bool> fault_{false};
    Callback callback_;
};
