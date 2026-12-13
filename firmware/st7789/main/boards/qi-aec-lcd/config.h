#pragma once
#include <driver/gpio.h>
#include "sdkconfig.h"

// Candidate pin map for a generic ESP32-S3 DevKit with 16 MB flash / 8 MB PSRAM.
// Avoid GPIO45 (strapping) and GPIO48 (often connected to onboard RGB LED).
#define AUDIO_INPUT_SAMPLE_RATE 24000
#define AUDIO_OUTPUT_SAMPLE_RATE 24000
#define AUDIO_I2S_GPIO_MCLK GPIO_NUM_16
#define AUDIO_I2S_GPIO_BCLK GPIO_NUM_9
#define AUDIO_I2S_GPIO_WS GPIO_NUM_4
#define AUDIO_I2S_GPIO_DIN GPIO_NUM_10   // Vendor module silk DI (ESP32 receive).
#define AUDIO_I2S_GPIO_DOUT GPIO_NUM_8   // Vendor module silk DO (ESP32 playback).
#define AUDIO_CODEC_PA_PIN GPIO_NUM_7
#define AUDIO_CODEC_I2C_SDA_PIN GPIO_NUM_17
#define AUDIO_CODEC_I2C_SCL_PIN GPIO_NUM_18
// This board responds at 7-bit address 0x41 (verified on the connected hardware).
// esp_codec_dev accepts the 8-bit address and shifts it right by one internally.
#define AUDIO_CODEC_ES7210_ADDR (0x41 << 1)
#define BOOT_BUTTON_GPIO GPIO_NUM_0
#define TOUCH_BUTTON_GPIO GPIO_NUM_47
#define VOLUME_ENCODER_CLK_GPIO GPIO_NUM_1
#define VOLUME_ENCODER_DT_GPIO GPIO_NUM_2

// Seven-pin SPI OLED is the default; old ST7789 remains selectable.
#if defined(CONFIG_QI_DISPLAY_ILI9225)
#define DISPLAY_WIDTH 176
#define DISPLAY_HEIGHT 220
#elif defined(CONFIG_QI_DISPLAY_ST7789_240X320)
#define DISPLAY_WIDTH 320
#define DISPLAY_HEIGHT 240
#elif defined(CONFIG_QI_DISPLAY_ST7789)
#define DISPLAY_WIDTH 240
#define DISPLAY_HEIGHT 240
#define DISPLAY_BACKLIGHT_PIN GPIO_NUM_21
#else
#define DISPLAY_WIDTH 128
#define DISPLAY_HEIGHT 64
#endif
#define DISPLAY_CS_PIN GPIO_NUM_11
#define DISPLAY_CLK_PIN GPIO_NUM_12
#define DISPLAY_MOSI_PIN GPIO_NUM_13
#define DISPLAY_DC_PIN GPIO_NUM_14
#define DISPLAY_RST_PIN GPIO_NUM_15
#define DISPLAY_OFFSET_X 0
#define DISPLAY_OFFSET_Y 0
#define DISPLAY_INVERT_COLOR true
#if defined(CONFIG_QI_DISPLAY_ST7789_240X320)
#define DISPLAY_SWAP_XY true
#define DISPLAY_MIRROR_X true
#define DISPLAY_MIRROR_Y false
#else
#define DISPLAY_MIRROR_X false
#define DISPLAY_MIRROR_Y false
#define DISPLAY_SWAP_XY false
#endif
#define DISPLAY_SPI_MODE 0
