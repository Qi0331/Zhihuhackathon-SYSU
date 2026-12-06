/*
 * SPDX-FileCopyrightText: 2022-2026 Espressif Systems (Shanghai) CO LTD (esp_lcd_ili9341, on which this is based)
 * SPDX-FileCopyrightText: 2026 esp_lcd_ili9225 contributors
 *
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * @file
 * @brief ESP LCD: ILI9225 (176 x 220, RGB565)
 */

#pragma once
#define ESP_LCD_ILI9225_VER_MAJOR 1
#define ESP_LCD_ILI9225_VER_MINOR 0
#define ESP_LCD_ILI9225_VER_PATCH 0

#include "esp_lcd_panel_vendor.h"

#ifdef __cplusplus
extern "C" {
#endif

/**
 * @brief Native resolution of the ILI9225 (portrait orientation, before swap_xy)
 */
#define ILI9225_H_RES   (176)
#define ILI9225_V_RES   (220)

/**
 * @brief ILI9225 register indexes
 *
 * Unlike MIPI-DCS controllers (ILI9341 etc.), the ILI9225 uses an index register
 * followed by a single 16-bit register value. Every entry of an init sequence is
 * therefore `{register, (uint8_t[]){value_hi, value_lo}, 2, delay_ms}`.
 */
#define ILI9225_REG_DRIVER_CODE         0x00
#define ILI9225_REG_DRIVER_OUTPUT_CTRL  0x01
#define ILI9225_REG_LCD_AC_DRIVING_CTRL 0x02
#define ILI9225_REG_ENTRY_MODE          0x03
#define ILI9225_REG_DISP_CTRL1          0x07
#define ILI9225_REG_BLANK_PERIOD_CTRL1  0x08
#define ILI9225_REG_FRAME_CYCLE_CTRL    0x0B
#define ILI9225_REG_INTERFACE_CTRL      0x0C
#define ILI9225_REG_OSC_CTRL            0x0F
#define ILI9225_REG_POWER_CTRL1         0x10
#define ILI9225_REG_POWER_CTRL2         0x11
#define ILI9225_REG_POWER_CTRL3         0x12
#define ILI9225_REG_POWER_CTRL4         0x13
#define ILI9225_REG_POWER_CTRL5         0x14
#define ILI9225_REG_VCI_RECYCLING       0x15
#define ILI9225_REG_RAM_ADDR_SET1       0x20  /*!< Horizontal GRAM address (AD7..AD0) */
#define ILI9225_REG_RAM_ADDR_SET2       0x21  /*!< Vertical GRAM address (AD15..AD8) */
#define ILI9225_REG_GRAM_DATA           0x22
#define ILI9225_REG_GATE_SCAN_CTRL      0x30
#define ILI9225_REG_VERT_SCROLL_CTRL1   0x31
#define ILI9225_REG_VERT_SCROLL_CTRL2   0x32
#define ILI9225_REG_VERT_SCROLL_CTRL3   0x33
#define ILI9225_REG_PARTIAL_DRIVING_POS1 0x34
#define ILI9225_REG_PARTIAL_DRIVING_POS2 0x35
#define ILI9225_REG_HORIZ_WINDOW_ADDR1  0x36  /*!< Horizontal window end (HEA) */
#define ILI9225_REG_HORIZ_WINDOW_ADDR2  0x37  /*!< Horizontal window start (HSA) */
#define ILI9225_REG_VERT_WINDOW_ADDR1   0x38  /*!< Vertical window end (VEA) */
#define ILI9225_REG_VERT_WINDOW_ADDR2   0x39  /*!< Vertical window start (VSA) */
#define ILI9225_REG_GAMMA_CTRL1         0x50
#define ILI9225_REG_GAMMA_CTRL2         0x51
#define ILI9225_REG_GAMMA_CTRL3         0x52
#define ILI9225_REG_GAMMA_CTRL4         0x53
#define ILI9225_REG_GAMMA_CTRL5         0x54
#define ILI9225_REG_GAMMA_CTRL6         0x55
#define ILI9225_REG_GAMMA_CTRL7         0x56
#define ILI9225_REG_GAMMA_CTRL8         0x57
#define ILI9225_REG_GAMMA_CTRL9         0x58
#define ILI9225_REG_GAMMA_CTRL10        0x59

/**
 * @brief LCD panel initialization commands.
 *
 */
typedef struct {
    int cmd;                /*<! The register index */
    const void *data;       /*<! Buffer that holds the register value, big-endian (2 bytes) */
    size_t data_bytes;      /*<! Size of `data` in memory, in bytes (normally 2) */
    unsigned int delay_ms;  /*<! Delay in milliseconds after this command */
} ili9225_lcd_init_cmd_t;

/**
 * @brief LCD panel vendor configuration.
 *
 * @note  This structure needs to be passed to the `vendor_config` field in `esp_lcd_panel_dev_config_t`.
 *
 */
typedef struct {
    const ili9225_lcd_init_cmd_t
    *init_cmds;     /*!< Pointer to initialization commands array. Set to NULL if using default commands.
                                                 *   The array should be declared as `static const` and positioned outside the function.
                                                 *   Please refer to `vendor_specific_init_default` in source file.
                                                 */
    uint16_t init_cmds_size;                    /*<! Number of commands in above array */
} ili9225_vendor_config_t;

/**
 * @brief Create LCD panel for model ILI9225
 *
 * @note  Vendor specific initialization can be different between manufacturers, should consult the LCD supplier for initialization sequence code.
 * @note  Only 16 bits per pixel (RGB565) is supported.
 * @note  The panel IO must be created with `lcd_cmd_bits = 16` and `lcd_param_bits = 8`
 *        (see `ILI9225_PANEL_IO_SPI_CONFIG`).
 *
 * @param[in] io LCD panel IO handle
 * @param[in] panel_dev_config general panel device configuration
 * @param[out] ret_panel Returned LCD panel handle
 * @return
 *          - ESP_ERR_INVALID_ARG   if parameter is invalid
 *          - ESP_ERR_NOT_SUPPORTED if bits_per_pixel or color order is not supported
 *          - ESP_ERR_NO_MEM        if out of memory
 *          - ESP_OK                on success
 */
esp_err_t esp_lcd_new_panel_ili9225(const esp_lcd_panel_io_handle_t io,
                                    const esp_lcd_panel_dev_config_t *panel_dev_config, esp_lcd_panel_handle_t *ret_panel);

/**
 * @brief LCD panel bus configuration structure
 *
 * @param[in] sclk SPI clock pin number
 * @param[in] mosi SPI MOSI pin number
 * @param[in] max_trans_sz Maximum transfer size in bytes
 *
 */
#define ILI9225_PANEL_BUS_SPI_CONFIG(sclk, mosi, max_trans_sz)  \
    {                                                           \
        .sclk_io_num = sclk,                                    \
        .mosi_io_num = mosi,                                    \
        .miso_io_num = -1,                                      \
        .quadhd_io_num = -1,                                    \
        .quadwp_io_num = -1,                                    \
        .max_transfer_sz = max_trans_sz,                        \
    }

/**
 * @brief LCD panel IO configuration structure
 *
 * @note The ILI9225 index register is sent as 16 bits (0x00, reg) and register values as two bytes.
 *       Most ILI9225 modules are fine at 20-40 MHz; lower `pclk_hz` if you see corruption.
 *
 * @param[in] cs SPI chip select pin number
 * @param[in] dc SPI data/command (RS) pin number
 * @param[in] cb Callback function when SPI transfer is done
 * @param[in] cb_ctx Callback function context
 *
 */
#define ILI9225_PANEL_IO_SPI_CONFIG(cs, dc, callback, callback_ctx) \
    {                                                               \
        .cs_gpio_num = cs,                                          \
        .dc_gpio_num = dc,                                          \
        .spi_mode = 0,                                              \
        .pclk_hz = 20 * 1000 * 1000,                                \
        .trans_queue_depth = 10,                                    \
        .on_color_trans_done = callback,                            \
        .user_ctx = callback_ctx,                                   \
        .lcd_cmd_bits = 16,                                         \
        .lcd_param_bits = 8,                                        \
    }

#ifdef __cplusplus
}
#endif
