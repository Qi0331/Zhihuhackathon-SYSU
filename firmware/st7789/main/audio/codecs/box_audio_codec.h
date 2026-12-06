#ifndef _BOX_AUDIO_CODEC_H
#define _BOX_AUDIO_CODEC_H

#include "audio_codec.h"

#include <esp_codec_dev.h>
#include <esp_codec_dev_defaults.h>
#include <mutex>


class BoxAudioCodec : public AudioCodec {
public:
    struct SlotMap {
        int mic1;
        int mic2;
        int reference;
        bool log_peaks;
    };
private:
    bool mapped_capture_ = false;
    SlotMap slots_{0, -1, -1, false};
    std::vector<int16_t> raw_slots_;
    int peaks_[4] = {};
    int64_t last_peak_log_us_ = 0;
    const audio_codec_data_if_t* data_if_ = nullptr;
    const audio_codec_ctrl_if_t* out_ctrl_if_ = nullptr;
    const audio_codec_if_t* out_codec_if_ = nullptr;
    const audio_codec_ctrl_if_t* in_ctrl_if_ = nullptr;
    const audio_codec_if_t* in_codec_if_ = nullptr;
    const audio_codec_gpio_if_t* gpio_if_ = nullptr;

    esp_codec_dev_handle_t output_dev_ = nullptr;
    esp_codec_dev_handle_t input_dev_ = nullptr;
    std::mutex data_if_mutex_;
#ifdef CONFIG_QI_MOSS_ENABLE
    RealtimePcmSink realtime_sink_;
#endif

    void CreateDuplexChannels(gpio_num_t mclk, gpio_num_t bclk, gpio_num_t ws, gpio_num_t dout, gpio_num_t din);

    virtual int Read(int16_t* dest, int samples) override;
    virtual int Write(const int16_t* data, int samples) override;

public:
    BoxAudioCodec(void* i2c_master_handle, int input_sample_rate, int output_sample_rate,
        gpio_num_t mclk, gpio_num_t bclk, gpio_num_t ws, gpio_num_t dout, gpio_num_t din,
        gpio_num_t pa_pin, uint8_t es8311_addr, uint8_t es7210_addr, bool input_reference, const SlotMap* slot_map = nullptr);
    virtual ~BoxAudioCodec();

    virtual void SetOutputVolume(int volume) override;
    virtual void EnableInput(bool enable) override;
    virtual void EnableOutput(bool enable) override;
#ifdef CONFIG_QI_MOSS_ENABLE
    bool QueueRealtimePcm(const int16_t* pcm, size_t n, uint32_t epoch, uint32_t frame) override;
    void BeginRealtimeReply(uint32_t epoch) override { realtime_sink_.Begin(epoch); }
    void StopRealtimeReply(uint32_t epoch, bool report = true) override { realtime_sink_.Stop(epoch, report); }
    void SetRealtimeCallback(RealtimePcmSink::Callback cb) override { realtime_sink_.SetCallback(std::move(cb)); }
#endif
};

#endif // _BOX_AUDIO_CODEC_H
