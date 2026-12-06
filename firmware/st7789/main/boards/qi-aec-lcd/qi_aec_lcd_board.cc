#include "wifi_board.h"
#include "codecs/box_audio_codec.h"
#include "display/lcd_display.h"
#include "display/oled_display.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include "application.h"
#include "button.h"
#include "config.h"
#include "esp_lcd_ili9225.h"
#include "settings.h"
#include "assets/lang_config.h"
#include <driver/i2c_master.h>
#include <driver/spi_common.h>
#include <esp_lcd_panel_io.h>
#include <esp_lcd_panel_ops.h>
#include <esp_lcd_panel_vendor.h>
#if defined(CONFIG_QI_DISPLAY_SH1106)
#include <esp_lcd_panel_sh1106.h>
#endif
#include <esp_log.h>
#include <esp_timer.h>
#include <algorithm>

#define TAG "QiAecLcd"

class QiAecLcdBoard : public WifiBoard {
private:
    i2c_master_bus_handle_t audio_i2c_ = nullptr;
    Display* display_ = nullptr;
    Button boot_button_{BOOT_BUTTON_GPIO};
    Button touch_button_{TOUCH_BUTTON_GPIO};
    Button volume_up_button_{VOLUME_UP_BUTTON_GPIO};
    Button volume_down_button_{VOLUME_DOWN_BUTTON_GPIO};
    esp_timer_handle_t encoder_timer_ = nullptr;
    unsigned encoder_state_ = 0;
    int encoder_quarters_ = 0;

    unsigned ReadEncoder() const {
        return (gpio_get_level(VOLUME_ENCODER_CLK_GPIO) << 1) | gpio_get_level(VOLUME_ENCODER_DT_GPIO);
    }

    void PollEncoder() {
        const unsigned next = ReadEncoder();
        if (next == encoder_state_) return;
        // Adjacent Gray-code transitions cancel contact bounce. Discard skipped states.
        static constexpr int8_t steps[16] = {0,-1,1,0, 1,0,0,-1, -1,0,0,1, 0,1,-1,0};
        if ((next ^ encoder_state_) == 3) {
            encoder_quarters_ = 0;
        } else {
            encoder_quarters_ += steps[encoder_state_ * 4 + next];
        }
        encoder_state_ = next;
        if (encoder_quarters_ != 4 && encoder_quarters_ != -4) return;
        const int delta = encoder_quarters_ > 0 ? 5 : -5;
        encoder_quarters_ = 0;
        Application::GetInstance().Schedule([this, delta]() {
            auto codec = GetAudioCodec();
            const int current = codec->output_volume();
            const int volume = std::clamp(current + delta, 0, 100);
            if (volume != current) codec->SetOutputVolume(volume);
            GetDisplay()->ShowNotification(Lang::Strings::VOLUME + std::to_string(volume));
        });
    }

    void InitializeEncoder() {
        gpio_config_t pins = {};
        pins.pin_bit_mask = (1ULL << VOLUME_ENCODER_CLK_GPIO) | (1ULL << VOLUME_ENCODER_DT_GPIO);
        pins.mode = GPIO_MODE_INPUT;
        pins.pull_up_en = GPIO_PULLUP_ENABLE;
        ESP_ERROR_CHECK(gpio_config(&pins));
        encoder_state_ = ReadEncoder();
        esp_timer_create_args_t timer = {};
        timer.callback = [](void* board) { static_cast<QiAecLcdBoard*>(board)->PollEncoder(); };
        timer.arg = this;
        timer.name = "qi_volume_encoder";
        timer.skip_unhandled_events = true;
        ESP_ERROR_CHECK(esp_timer_create(&timer, &encoder_timer_));
        ESP_ERROR_CHECK(esp_timer_start_periodic(encoder_timer_, 1000));
    }

    void InitializeAudioBus() {
        // Keep PA muted before the codec driver takes control.
        ESP_ERROR_CHECK(gpio_reset_pin(AUDIO_CODEC_PA_PIN));
        ESP_ERROR_CHECK(gpio_set_level(AUDIO_CODEC_PA_PIN, 0));
        ESP_ERROR_CHECK(gpio_set_direction(AUDIO_CODEC_PA_PIN, GPIO_MODE_OUTPUT));
        i2c_master_bus_config_t cfg = {};
        cfg.i2c_port = I2C_NUM_1;
        cfg.sda_io_num = AUDIO_CODEC_I2C_SDA_PIN;
        cfg.scl_io_num = AUDIO_CODEC_I2C_SCL_PIN;
        cfg.clk_source = I2C_CLK_SRC_DEFAULT;
        cfg.glitch_ignore_cnt = 7;
        cfg.flags.enable_internal_pullup = true;
        ESP_ERROR_CHECK(i2c_new_master_bus(&cfg, &audio_i2c_));
        // Probe 7-bit addresses before the esp_codec_dev driver initializes.
        for (int addr = 0x08; addr < 0x78; ++addr) {
            if (i2c_master_probe(audio_i2c_, addr, 10) == ESP_OK) {
                ESP_LOGI(TAG, "Audio I2C device: 0x%02x", addr);
            }
        }
    }

    void InitializeDisplay() {
        spi_bus_config_t bus = {};
        bus.mosi_io_num = DISPLAY_MOSI_PIN;
        bus.miso_io_num = GPIO_NUM_NC;
        bus.sclk_io_num = DISPLAY_CLK_PIN;
        bus.quadwp_io_num = GPIO_NUM_NC;
        bus.quadhd_io_num = GPIO_NUM_NC;
        bus.max_transfer_sz = DISPLAY_WIDTH * DISPLAY_HEIGHT * sizeof(uint16_t);
        ESP_ERROR_CHECK(spi_bus_initialize(SPI3_HOST, &bus, SPI_DMA_CH_AUTO));

        esp_lcd_panel_io_handle_t io = nullptr;
        esp_lcd_panel_io_spi_config_t io_cfg = {};
        io_cfg.cs_gpio_num = DISPLAY_CS_PIN;
        io_cfg.dc_gpio_num = DISPLAY_DC_PIN;
        io_cfg.spi_mode = DISPLAY_SPI_MODE;
#if defined(CONFIG_QI_DISPLAY_ILI9225)
        io_cfg.pclk_hz = 1000 * 1000;
#elif defined(CONFIG_QI_DISPLAY_ST7789_240X320)
        io_cfg.pclk_hz = 4 * 1000 * 1000;
#elif defined(CONFIG_QI_DISPLAY_ST7789)
        io_cfg.pclk_hz = 20 * 1000 * 1000;
#else
        io_cfg.pclk_hz = 4 * 1000 * 1000;
        io_cfg.flags.dc_low_on_param = 1; // OLED command arguments also require DC low.
#endif
        io_cfg.trans_queue_depth = 10;
        #ifdef CONFIG_QI_DISPLAY_ILI9225
        io_cfg.lcd_cmd_bits = 16;
#else
        io_cfg.lcd_cmd_bits = 8;
#endif
        io_cfg.lcd_param_bits = 8;
        ESP_ERROR_CHECK(esp_lcd_new_panel_io_spi(SPI3_HOST, &io_cfg, &io));
        esp_lcd_panel_handle_t panel = nullptr;
        esp_lcd_panel_dev_config_t cfg = {};
        cfg.reset_gpio_num = DISPLAY_RST_PIN;
#if defined(CONFIG_QI_DISPLAY_ILI9225)
        cfg.rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB;
        cfg.bits_per_pixel = 16;
        ESP_ERROR_CHECK(esp_lcd_new_panel_ili9225(io, &cfg, &panel));
        ESP_ERROR_CHECK(esp_lcd_panel_reset(panel));
        ESP_ERROR_CHECK(esp_lcd_panel_init(panel));
        display_ = new SpiLcdDisplay(io, panel, DISPLAY_WIDTH, DISPLAY_HEIGHT, 0, 0, false, false, false);
#elif defined(CONFIG_QI_DISPLAY_ST7789) || defined(CONFIG_QI_DISPLAY_ST7789_240X320)
        cfg.rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB;
        cfg.bits_per_pixel = 16;
        ESP_ERROR_CHECK(esp_lcd_new_panel_st7789(io, &cfg, &panel));
        ESP_ERROR_CHECK(esp_lcd_panel_reset(panel));
        ESP_ERROR_CHECK(esp_lcd_panel_init(panel));
        ESP_ERROR_CHECK(esp_lcd_panel_invert_color(panel, DISPLAY_INVERT_COLOR));
        ESP_ERROR_CHECK(esp_lcd_panel_swap_xy(panel, DISPLAY_SWAP_XY));
        ESP_ERROR_CHECK(esp_lcd_panel_mirror(panel, DISPLAY_MIRROR_X, DISPLAY_MIRROR_Y));
        display_ = new SpiLcdDisplay(io, panel, DISPLAY_WIDTH, DISPLAY_HEIGHT,
            DISPLAY_OFFSET_X, DISPLAY_OFFSET_Y, DISPLAY_MIRROR_X, DISPLAY_MIRROR_Y, DISPLAY_SWAP_XY);
#else
        cfg.bits_per_pixel = 1;
#if defined(CONFIG_QI_DISPLAY_SH1106)
        // SH1106 has page-addressed RAM with a two-column visible-area offset.
        // Use the project's existing SH1106 driver instead of SSD1306 transport.
        ESP_ERROR_CHECK(esp_lcd_new_panel_sh1106(io, &cfg, &panel));
        ESP_ERROR_CHECK(esp_lcd_panel_reset(panel));
        ESP_ERROR_CHECK(esp_lcd_panel_init(panel));
        static const uint8_t blank[128 * 64 / 8] = {};
        ESP_ERROR_CHECK(esp_lcd_panel_draw_bitmap(panel, 0, 0, 128, 64, blank));
        ESP_LOGI(TAG, "SH1106 SPI OLED 128x64 (page addressing, column offset 2)");
#else
        esp_lcd_panel_ssd1306_config_t oled_cfg = {};
        oled_cfg.height = DISPLAY_HEIGHT;
        cfg.vendor_config = &oled_cfg;
        ESP_ERROR_CHECK(esp_lcd_new_panel_ssd1306(io, &cfg, &panel));
        ESP_ERROR_CHECK(esp_lcd_panel_reset(panel));
#if defined(CONFIG_QI_DISPLAY_SSD1309)
        // SSD1309 uses an external OLED panel supply, not SSD1306's charge pump.
        // Reuse the compatible horizontal-addressing bitmap transport only.
        // DC is controlled by the SPI panel IO; command arguments are sent as
        // parameters, as in the ESP-IDF SSD1306 transport.
        auto cmd = [io](int c) { ESP_ERROR_CHECK(esp_lcd_panel_io_tx_param(io, c, nullptr, 0)); };
        auto param = [io](int c, uint8_t v) { ESP_ERROR_CHECK(esp_lcd_panel_io_tx_param(io, c, &v, 1)); };
        vTaskDelay(pdMS_TO_TICKS(100));
        cmd(0xAE);
        param(0xD5, 0xA0);
        param(0xA8, 0x3F);
        param(0xD3, 0x00);
        cmd(0x40);
        param(0x20, 0x00);
        cmd(0xA1);
        cmd(0xC8);
        param(0xDA, 0x12);
        param(0x81, 0x7F);
        param(0xD9, 0x22);
        param(0xDB, 0x34);
        cmd(0xA4);
        cmd(0xA6);
        ESP_LOGI(TAG, "SSD1309-compatible SPI OLED 128x64 (candidate)");
#else
        ESP_ERROR_CHECK(esp_lcd_panel_init(panel));
        ESP_LOGI(TAG, "SSD1306 SPI OLED 128x64");
#endif
#endif
        ESP_ERROR_CHECK(esp_lcd_panel_disp_on_off(panel, true));
        display_ = new OledDisplay(io, panel, DISPLAY_WIDTH, DISPLAY_HEIGHT,
            DISPLAY_MIRROR_X, DISPLAY_MIRROR_Y);
#endif
    }

    void InitializeButtons() {
        boot_button_.OnClick([this]() {
            auto& app = Application::GetInstance();
            if (app.GetDeviceState() == kDeviceStateStarting) {
                EnterWifiConfigMode();
                return;
            }
            app.ToggleChatState();
        });
        touch_button_.OnPressDown([this]() {
            Application::GetInstance().StartListening();
        });
        touch_button_.OnPressUp([this]() {
            Application::GetInstance().StopListening();
        });

        volume_up_button_.OnClick([this]() {
            auto codec = GetAudioCodec();
            auto volume = codec->output_volume() + 10;
            if (volume > 100) {
                volume = 100;
            }
            codec->SetOutputVolume(volume);
            GetDisplay()->ShowNotification(Lang::Strings::VOLUME + std::to_string(volume));
        });

        volume_up_button_.OnLongPress([this]() {
            GetAudioCodec()->SetOutputVolume(100);
            GetDisplay()->ShowNotification(Lang::Strings::MAX_VOLUME);
        });

        volume_down_button_.OnClick([this]() {
            auto codec = GetAudioCodec();
            auto volume = codec->output_volume() - 10;
            if (volume < 0) {
                volume = 0;
            }
            codec->SetOutputVolume(volume);
            GetDisplay()->ShowNotification(Lang::Strings::VOLUME + std::to_string(volume));
        });

        volume_down_button_.OnLongPress([this]() {
            GetAudioCodec()->SetOutputVolume(0);
            GetDisplay()->ShowNotification(Lang::Strings::MUTED);
        });
    }


public:
    QiAecLcdBoard() {
        InitializeAudioBus();
        InitializeDisplay();
        InitializeButtons();
        InitializeEncoder();
        if (auto backlight = GetBacklight()) {
            backlight->RestoreBrightness();
        }
    }
    AudioCodec* GetAudioCodec() override {
        // Slot order is a hardware fact, not inferred from the seller's photo.
        // The codec reads all four slots and exposes only the configured M/MM/MR/MMR stream.
        static BoxAudioCodec::SlotMap slots{
            CONFIG_QI_MIC1_SLOT, CONFIG_QI_MIC2_SLOT, CONFIG_QI_REFERENCE_SLOT,
#ifdef CONFIG_QI_AUDIO_SLOT_LOG
            true
#else
            false
#endif
        };
#ifdef CONFIG_QI_MOSS_ENABLE
        static bool loaded = false;
        if (!loaded) {
            Settings settings("moss", false);
            int mic1 = settings.GetInt("mic1", slots.mic1);
            int mic2 = settings.GetInt("mic2", slots.mic2);
            int reference = settings.GetInt("reference", slots.reference);
            if (mic1 >= 0 && mic1 <= 3 && mic2 >= -1 && mic2 <= 3 && reference >= -1 && reference <= 3 &&
                mic1 != mic2 && mic1 != reference && (mic2 < 0 || mic2 != reference)) {
                slots.mic1 = mic1; slots.mic2 = mic2; slots.reference = reference;
            } else { ESP_LOGE(TAG, "Invalid saved TDM slots, using build defaults"); }
            loaded = true;
        }
#endif
        static BoxAudioCodec codec(audio_i2c_, AUDIO_INPUT_SAMPLE_RATE, AUDIO_OUTPUT_SAMPLE_RATE,
            AUDIO_I2S_GPIO_MCLK, AUDIO_I2S_GPIO_BCLK, AUDIO_I2S_GPIO_WS,
            AUDIO_I2S_GPIO_DOUT, AUDIO_I2S_GPIO_DIN, AUDIO_CODEC_PA_PIN,
            ES8311_CODEC_DEFAULT_ADDR, AUDIO_CODEC_ES7210_ADDR,
            slots.reference >= 0, &slots);
        return &codec;
    }
    Display* GetDisplay() override { return display_; }
#if defined(CONFIG_QI_DISPLAY_ST7789)
    Backlight* GetBacklight() override {
        static PwmBacklight backlight(DISPLAY_BACKLIGHT_PIN, false);
        return &backlight;
    }
#endif
    // Board::GetLed() returns NoLed. No LED matrix or lamp is instantiated.
};

DECLARE_BOARD(QiAecLcdBoard);
