#include "moss_protocol.h"
#include "application.h"
#include "board.h"
#include "settings.h"
#include "system_info.h"
#include <esp_log.h>
#include <esp_system.h>
#include <cstdio>
#include <cstring>

#define TAG "MossProtocol"
namespace {
constexpr EventBits_t kReady = BIT0, kFailed = BIT1;
uint32_t ReadLe32(const char* p) {
    const auto* b = reinterpret_cast<const uint8_t*>(p);
    return uint32_t(b[0]) | uint32_t(b[1]) << 8 | uint32_t(b[2]) << 16 | uint32_t(b[3]) << 24;
}
const char* String(const cJSON* root, const char* key) {
    const auto* item = cJSON_GetObjectItem(root, key);
    return cJSON_IsString(item) ? item->valuestring : "";
}
uint32_t Number(const cJSON* root, const char* key) {
    const auto* item = cJSON_GetObjectItem(root, key);
    return cJSON_IsNumber(item) && item->valuedouble >= 0 && item->valuedouble <= UINT32_MAX ?
        static_cast<uint32_t>(item->valuedouble) : 0;
}
void ConsoleCommand(const std::string& line) {
#ifdef CONFIG_QI_MOSS_ENABLE
    if (line == "MOSS INFO") {
        Settings settings("moss", false);
        ESP_LOGI(TAG, "CONFIG url=%s mic1=%ld mic2=%ld ref=%ld token_set=%s",
            settings.GetString("url", CONFIG_QI_MOSS_GATEWAY_URL).c_str(),
            (long)settings.GetInt("mic1", CONFIG_QI_MIC1_SLOT),
            (long)settings.GetInt("mic2", CONFIG_QI_MIC2_SLOT),
            (long)settings.GetInt("reference", CONFIG_QI_REFERENCE_SLOT),
            settings.GetString("token").empty() ? "no" : "yes");
    } else if (line.rfind("MOSS URL ", 0) == 0) {
        auto url = line.substr(9);
        if ((url.rfind("ws://", 0) != 0 && url.rfind("wss://", 0) != 0) || url.size() > 240 ||
            url.find_first_of(" \r\n\t@") != std::string::npos) {
            ESP_LOGW(TAG, "CONFIG ERROR invalid URL"); return;
        }
        { Settings s("moss", true); s.SetString("url", url); }
        ESP_LOGI(TAG, "CONFIG URL OK");
    } else if (line.rfind("MOSS TOKEN ", 0) == 0) {
        auto token = line.substr(11);
        if (token.size() < 16 || token.size() > 160 || token.find_first_of(" \r\n\t") != std::string::npos) {
            ESP_LOGW(TAG, "CONFIG ERROR invalid device token"); return;
        }
        { Settings s("moss", true); s.SetString("token", token); }
        ESP_LOGI(TAG, "CONFIG TOKEN OK");  // Never echo credentials.
    } else if (line.rfind("MOSS SLOTS ", 0) == 0) {
        int m1, m2, ref; char extra;
        if (sscanf(line.c_str() + 11, "%d %d %d %c", &m1, &m2, &ref, &extra) != 3 ||
            m1 < 0 || m1 > 3 || m2 < -1 || m2 > 3 || ref < -1 || ref > 3 ||
            m1 == m2 || m1 == ref || (m2 >= 0 && m2 == ref)) {
            ESP_LOGW(TAG, "CONFIG ERROR slots must be distinct, mic1=0..3, mic2/ref=-1..3"); return;
        }
        { Settings s("moss", true); s.SetInt("mic1", m1); s.SetInt("mic2", m2); s.SetInt("reference", ref); }
        ESP_LOGI(TAG, "CONFIG SLOTS OK; reboot to apply");
    } else if (line == "MOSS REBOOT") {
        ESP_LOGI(TAG, "CONFIG REBOOT OK");
        vTaskDelay(pdMS_TO_TICKS(100));
        esp_restart();
    }
#endif
}
}

void StartMossConsole() {
#ifdef CONFIG_QI_MOSS_ENABLE
    xTaskCreate([](void*) {
        std::string line;
        bool overflow = false;
        setvbuf(stdin, nullptr, _IONBF, 0);
        while (true) {
            int ch = getchar();
            if (ch == EOF) { clearerr(stdin); vTaskDelay(pdMS_TO_TICKS(20)); continue; }
            if (ch == '\n' || ch == '\r') {
                if (!overflow && line.rfind("MOSS ", 0) == 0) ConsoleCommand(line);
                line.clear(); overflow = false;
            } else if (!overflow && ch >= 32 && ch < 127) {
                if (line.size() < 300) line.push_back(char(ch));
                else { line.clear(); overflow = true; }
            }
        }
    }, "moss_config", 4096, nullptr, 2, nullptr);
#endif
}

MossProtocol::MossProtocol() { events_ = xEventGroupCreate(); server_sample_rate_ = 24000; server_frame_duration_ = 20; }
MossProtocol::~MossProtocol() { CloseAudioChannel(); vEventGroupDelete(events_); }

bool MossProtocol::IsAudioChannelOpened() const {
    return ready_ && socket_ && socket_->IsConnected();
}

bool MossProtocol::SendText(const std::string& text) {
    return socket_ && socket_->IsConnected() && socket_->Send(text);
}

bool MossProtocol::OpenAudioChannel() {
#ifdef CONFIG_QI_MOSS_ENABLE
    CloseAudioChannel();
    Settings settings("moss", false);
    auto url = settings.GetString("url", CONFIG_QI_MOSS_GATEWAY_URL);
    auto token = settings.GetString("token");
    if (url.empty() || token.empty()) {
        SetError("请先运行电脑端配置工具，设置 MOSS 网关地址和设备令牌"); return false;
    }
    error_occurred_ = false;
    xEventGroupClearBits(events_, kReady | kFailed);
    auto codec = Board::GetInstance().GetAudioCodec();
    codec->EnableOutput(true);
    socket_ = Board::GetInstance().GetNetwork()->CreateWebSocket(1);
    if (!socket_) { SetError("无法创建 MOSS 网关连接"); return false; }
    socket_->SetHeader("Authorization", ("Bearer " + token).c_str());
    socket_->OnData([this](const char* data, size_t n, bool binary) {
        if (binary) {
            if (n < 12 || n > 12 + 960 || memcmp(data, "QPCM", 4) || (n - 12) % 2) {
                SetError("MOSS 网关音频数据格式错误"); return;
            }
            auto epoch = ReadLe32(data + 4);
            auto frame = ReadLe32(data + 8);
            if (!ready_ || !epoch || !frame || epoch != epoch_) return;
            auto packet = std::make_unique<AudioStreamPacket>();
            packet->sample_rate = 24000; packet->frame_duration = 20;
            packet->pcm16 = true; packet->epoch = epoch; packet->frame_id = frame;
            packet->payload.assign(data + 12, data + n);
            if (on_incoming_audio_) on_incoming_audio_(std::move(packet));
        } else { HandleText(data, n); }
    });
    socket_->OnDisconnected([this]() {
        ready_ = false; epoch_ = 0;
        Board::GetInstance().GetAudioCodec()->StopRealtimeReply(0, false);
        xEventGroupSetBits(events_, kFailed);
        if (on_audio_channel_closed_) on_audio_channel_closed_();
    });
    if (!socket_->Connect(url.c_str())) {
        socket_.reset(); SetError("无法连接电脑 MOSS 网关，请检查地址、Wi-Fi 和防火墙"); return false;
    }
    auto* root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "type", "hello");
    cJSON_AddNumberToObject(root, "version", 1);
    cJSON_AddStringToObject(root, "device_id", SystemInfo::GetMacAddress().c_str());
    cJSON_AddBoolToObject(root, "aec", codec->input_reference());
    cJSON_AddNumberToObject(root, "input_rate", 16000);
    cJSON_AddNumberToObject(root, "output_rate", 24000);
    // The decode queue accepts 40 packets. Reserve space for cancellation.
    cJSON_AddNumberToObject(root, "playback_window", 24);
    cJSON_AddBoolToObject(root, "timed_captions", true);
    auto* json = cJSON_PrintUnformatted(root);
    bool sent = SendText(json); cJSON_free(json); cJSON_Delete(root);
    auto bits = sent ? xEventGroupWaitBits(events_, kReady | kFailed, pdFALSE, pdFALSE, pdMS_TO_TICKS(60000)) : 0;
    if (!(bits & kReady) || !ready_) {
        CloseAudioChannel(); if (!error_occurred_) SetError("MOSS 会话建立失败，请查看电脑网关日志"); return false;
    }
    if (!codec->input_reference()) ESP_LOGW(TAG, "Reference slot not verified; use headphones/low speaker volume for initial tests");
    if (on_audio_channel_opened_) on_audio_channel_opened_();
    return true;
#else
    return false;
#endif
}

void MossProtocol::HandleText(const char* data, size_t size) {
    auto* root = cJSON_ParseWithLength(data, size);
    if (!root) return;
    const std::string type = String(root, "type");
    if (type == "hello" && Number(root, "version") == 1) {
        session_id_ = String(root, "session_id"); ready_ = true;
        xEventGroupSetBits(events_, kReady);
    } else if (type == "audio.start") {
        auto epoch = Number(root, "epoch");
        if (!ready_ || !epoch) { cJSON_Delete(root); return; }
        if (ready_ && epoch) {
            auto* codec = Board::GetInstance().GetAudioCodec();
            codec->EnableOutput(true);
            codec->BeginRealtimeReply(epoch);
            epoch_ = epoch;
        }
    } else if (type == "audio.stop") {
        auto epoch = Number(root, "epoch");
        if (!epoch || epoch != epoch_) { cJSON_Delete(root); return; }
        if (epoch && epoch == epoch_) {
            epoch_ = 0;
            Board::GetInstance().GetAudioCodec()->StopRealtimeReply(epoch, true);
        }
    } else if (type == "audio.end") {
        auto epoch = Number(root, "epoch");
        if (!epoch || epoch != epoch_) { cJSON_Delete(root); return; }
        if (epoch && epoch == epoch_) {
            epoch_ = 0;
            Board::GetInstance().GetAudioCodec()->StopRealtimeReply(epoch, false);
        }
    } else if (type == "tts" && cJSON_GetObjectItem(root, "epoch")) {
        // Timed captions are valid only while this exact reply is playing.
        const auto epoch = Number(root, "epoch");
        if (!ready_ || !epoch || epoch != epoch_) { cJSON_Delete(root); return; }
    } else if (type == "error") {
        SetError(std::string("MOSS: ") + String(root, "message"));
        xEventGroupSetBits(events_, kFailed);
    }
    if (on_incoming_json_) on_incoming_json_(root);
    cJSON_Delete(root);
}

void MossProtocol::CloseAudioChannel(bool) {
    bool was_ready = ready_.exchange(false);
    epoch_ = 0;
    Board::GetInstance().GetAudioCodec()->StopRealtimeReply(0, false);
    if (socket_) { socket_->OnDisconnected(nullptr); socket_.reset(); }
    if (was_ready && on_audio_channel_closed_) on_audio_channel_closed_();
}

bool MossProtocol::SendAudio(std::unique_ptr<AudioStreamPacket> packet) {
    // Wake-word pre-roll in the old project is Opus; never send it as raw PCM.
    if (!packet->pcm16) return true;
    return IsAudioChannelOpened() && socket_->Send(packet->payload.data(), packet->payload.size(), true);
}

void MossProtocol::SendStartListening(ListeningMode) { SendText("{\"type\":\"listen\",\"enabled\":true}"); }

void MossProtocol::SendPlaybackReceipt(const RealtimePcmSink::Receipt& receipt) {
    if (!IsAudioChannelOpened()) return;
    if (receipt.failed) { SetError("I2S 播放或回执异常，请检查串口日志"); CloseAudioChannel(); return; }
    auto* root = cJSON_CreateObject();
    cJSON_AddStringToObject(root, "type", receipt.stopped ? "playback.stopped" : "playback.frame");
    cJSON_AddNumberToObject(root, "epoch", receipt.epoch);
    cJSON_AddNumberToObject(root, "frame", receipt.frame);
    cJSON_AddNumberToObject(root, "samples", receipt.samples);
    auto* json = cJSON_PrintUnformatted(root);
    SendText(json); cJSON_free(json); cJSON_Delete(root);
}
