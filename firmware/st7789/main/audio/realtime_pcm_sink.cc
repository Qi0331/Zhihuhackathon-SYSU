#include "realtime_pcm_sink.h"
#include <algorithm>
#include <cstring>
#include <utility>
#include <esp_log.h>

RealtimePcmSink::RealtimePcmSink() {
    blocks_ = xQueueCreate(20, sizeof(Block));
    events_ = xQueueCreate(64, sizeof(Event));
    configASSERT(blocks_ && events_);
    xTaskCreate([](void* p) { static_cast<RealtimePcmSink*>(p)->ReceiptTask(); },
                "pcm_receipts", 4096, this, 4, &task_);
}

RealtimePcmSink::~RealtimePcmSink() {
    // The board codec lives for the lifetime of the application.
    if (task_) vTaskDelete(task_);
    vQueueDelete(blocks_);
    vQueueDelete(events_);
}

// Keep registration and dispatch in the same translation unit. Codec callers
// must not bake in a separate offset for the callback when the FIFO changes.
void RealtimePcmSink::SetCallback(Callback cb) {
    callback_ = std::move(cb);
}

void RealtimePcmSink::Attach(i2s_chan_handle_t channel) {
    channel_ = channel;
    i2s_event_callbacks_t callbacks = {};
    callbacks.on_sent = OnSent;
    ESP_ERROR_CHECK(i2s_channel_register_event_callback(channel, &callbacks, this));
}

bool RealtimePcmSink::Write(const int16_t* pcm, size_t samples, uint32_t epoch, uint32_t frame) {
    uint32_t generation;
    portENTER_CRITICAL(&mux_);
    generation = generation_;
    bool valid = epoch ? epoch == epoch_ : epoch_ == 0;
    portEXIT_CRITICAL(&mux_);
    if (!valid || fault_) return false;
    size_t offset = 0;
    do {
        Block b;
        b.epoch = epoch;
        b.frame = frame;
        b.generation = generation;
        b.samples = std::min(samples - offset, kSamples);
        b.final = offset + b.samples == samples;
        if (b.samples) memcpy(b.pcm, pcm + offset, b.samples * sizeof(int16_t));
        // Check cancellation between bounded waits; an interrupted producer must
        // not enqueue old audio after the stop fence.
        while (true) {
            portENTER_CRITICAL(&mux_);
            valid = generation == generation_ && (epoch ? epoch == epoch_ : epoch_ == 0);
            BaseType_t sent = valid ? xQueueSend(blocks_, &b, 0) : pdFALSE;
            portEXIT_CRITICAL(&mux_);
            if (!valid || fault_) return false;
            if (sent) break;
            // At 100 Hz pdMS_TO_TICKS(5) is zero and starves lower-priority
            // network tasks while the FIFO is full.
            vTaskDelay(std::max<TickType_t>(1, pdMS_TO_TICKS(5)));
        }
        offset += b.samples;
    } while (offset < samples);
    return true;
}

void RealtimePcmSink::Flush(uint32_t epoch, bool report, bool reset) {
    portENTER_CRITICAL(&mux_);
    // Ignore late stops for a previous reply; never stop a newer epoch.
    if (epoch && epoch != epoch_) { portEXIT_CRITICAL(&mux_); return; }
    const unsigned gaps = gap_count_, silence = missing_, played = played_;
    priming_ = gap_ = gap_count_ = missing_ = played_ = 0;
    ++generation_;
    xQueueReset(blocks_);
    for (auto& d : dma_) {
        if (d.buffer) memset(d.buffer, 0, d.size);
        d.block = {};
    }
    Event event;
    event.block.epoch = epoch_;
    event.stop = report;
    event.reset = reset;
    if (xQueueSend(events_, &event, 0) != pdTRUE) fault_ = true;
    epoch_ = 0;
    portEXIT_CRITICAL(&mux_);
    if (played) {
        ESP_LOGI("QiPcmSink", "audio_ms=%u gaps=%u gap_ms=%u", played * 5, gaps, silence * 5);
    }
}

void RealtimePcmSink::Begin(uint32_t epoch) {
    Flush(0, false, true);
    portENTER_CRITICAL(&mux_);
    epoch_ = epoch;
    priming_ = 12;  // Up to 60 ms, bounded even for one short final frame.
    portEXIT_CRITICAL(&mux_);
}

void RealtimePcmSink::Stop(uint32_t epoch, bool report) { Flush(epoch, report, false); }

void RealtimePcmSink::BeforeReconfigure() {
    Flush(0, false, true);
    portENTER_CRITICAL(&mux_);
    reconfiguring_ = true;
    for (auto& d : dma_) d = {};
    portEXIT_CRITICAL(&mux_);
}

void RealtimePcmSink::AfterReconfigure() {
    portENTER_CRITICAL(&mux_);
    reconfiguring_ = false;
    portEXIT_CRITICAL(&mux_);
}

bool RealtimePcmSink::OnSent(i2s_chan_handle_t, i2s_event_data_t* event, void* arg) {
    auto* self = static_cast<RealtimePcmSink*>(arg);
    BaseType_t wake = pdFALSE;
    portENTER_CRITICAL_ISR(&self->mux_);
    if (self->reconfiguring_) {
        portEXIT_CRITICAL_ISR(&self->mux_);
        return false;
    }
    Dma* current = nullptr;
    for (auto& d : self->dma_) {
        if (d.buffer == event->dma_buf) { current = &d; break; }
    }
    if (!current) {
        for (auto& d : self->dma_) {
            if (!d.buffer) { current = &d; d.buffer = event->dma_buf; d.size = event->size; break; }
        }
    }
    if (!current) {
        self->fault_ = true;
    } else {
        if (current->block.epoch && current->block.generation == self->generation_) {
            Event receipt;
            receipt.block = current->block;
            if (xQueueSendFromISR(self->events_, &receipt, &wake) != pdTRUE) self->fault_ = true;
        }
        current->block = {};
        const auto available = uxQueueMessagesWaitingFromISR(self->blocks_);
        // Buffer the first burst, then smooth short starvation. Always drain
        // the tail on timeout, even when the gateway is waiting for receipts.
        if (available && self->priming_ && available < 12) {
            --self->priming_;
        } else if (!available && self->epoch_ && self->played_) {
            ++self->gap_;
            self->priming_ = 12;
        } else if (available) {
            self->priming_ = 0;
            Block next;
            if (xQueueReceiveFromISR(self->blocks_, &next, &wake) == pdTRUE &&
                next.generation == self->generation_ && (next.epoch ? next.epoch == self->epoch_ : self->epoch_ == 0)) {
                if (event->size == kSamples * sizeof(int16_t)) {
                    if (next.epoch) {
                        if (self->gap_) {
                            ++self->gap_count_;
                            self->missing_ += self->gap_;
                            self->gap_ = 0;
                        }
                        ++self->played_;
                    }
                    memcpy(event->dma_buf, next.pcm, next.samples * sizeof(int16_t));
                    current->block = next;
                } else {
                    // A format mismatch must fail visibly, never acknowledge unheard audio.
                    self->fault_ = true;
                }
            }
        }
    }
    portEXIT_CRITICAL_ISR(&self->mux_);
    return wake == pdTRUE;
}

void RealtimePcmSink::ReceiptTask() {
    uint32_t epoch = 0, frame = 0, partial = 0;
    bool reported_fault = false;
    while (true) {
        Event event;
        if (xQueueReceive(events_, &event, pdMS_TO_TICKS(50)) == pdTRUE) {
            if (event.reset) { epoch = frame = partial = 0; continue; }
            if (event.stop) {
                if (callback_) callback_({event.block.epoch, frame, partial, true, false});
                epoch = frame = partial = 0;
            } else if (event.block.epoch) {
                if (epoch != event.block.epoch || frame != event.block.frame) {
                    epoch = event.block.epoch;
                    frame = event.block.frame;
                    partial = 0;
                }
                partial += event.block.samples;
                if (event.block.final) {
                    if (callback_) callback_({epoch, frame, partial, false, false});
                    frame = partial = 0;
                }
            }
        }
        if (fault_ && !reported_fault) {
            reported_fault = true;
            ESP_LOGE("QiPcmSink", "DMA format or receipt queue fault; stopping realtime audio");
            Stop(0, false);
            if (callback_) callback_({0, 0, 0, false, true});
        }
    }
}
