#pragma once
#include "protocol.h"
#include <web_socket.h>
#include <freertos/event_groups.h>
#include <atomic>

void StartMossConsole();

// Local Qi PCM protocol v1. The gateway owns the MOSS API key and cloud session.
class MossProtocol : public Protocol {
public:
    MossProtocol();
    ~MossProtocol();
    bool Start() override { return true; }
    bool OpenAudioChannel() override;
    void CloseAudioChannel(bool = true) override;
    bool IsAudioChannelOpened() const override;
    bool SendAudio(std::unique_ptr<AudioStreamPacket>) override;
    void SendStartListening(ListeningMode) override;
    void SendStopListening() override { CloseAudioChannel(); }
    void SendAbortSpeaking(AbortReason) override { CloseAudioChannel(); }
    void SendWakeWordDetected(const std::string&) override {}
    void SendMcpMessage(const std::string&) override {}
    void SendPlaybackReceipt(const RealtimePcmSink::Receipt&) override;
private:
    bool SendText(const std::string&) override;
    void HandleText(const char*, size_t);
    std::unique_ptr<WebSocket> socket_;
    EventGroupHandle_t events_;
    std::atomic<bool> ready_{false};
    std::atomic<uint32_t> epoch_{0};
};
