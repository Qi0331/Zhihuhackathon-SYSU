/*
 * SPDX-FileCopyrightText: 2022-2026 Espressif Systems (Shanghai) CO LTD (esp_lcd_ili9341, on which this is based)
 * SPDX-FileCopyrightText: 2026 esp_lcd_ili9225 contributors
 *
 * SPDX-License-Identifier: Apache-2.0
 */

#include <stdlib.h>
#include <sys/cdefs.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_lcd_panel_interface.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_lcd_panel_ops.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_check.h"
#include "esp_idf_version.h"

#include "esp_lcd_ili9225.h"

static const char *TAG = "ili9225";

/* R03h Entry Mode bits */
#define ILI9225_ENTRY_BGR_BIT       (1 << 12)
#define ILI9225_ENTRY_ID1_BIT       (1 << 5)    /* 1: vertical address increment */
#define ILI9225_ENTRY_ID0_BIT       (1 << 4)    /* 1: horizontal address increment */
#define ILI9225_ENTRY_AM_BIT        (1 << 3)    /* 1: address counter moves vertically first */
#define ILI9225_ENTRY_DIR_MASK      (ILI9225_ENTRY_ID1_BIT | ILI9225_ENTRY_ID0_BIT | ILI9225_ENTRY_AM_BIT)

/* R07h Display Control 1 bits */
#define ILI9225_DISP_REV_BIT        (1 << 2)

/* R10h Power Control 1 bits */
#define ILI9225_PWR1_STB_BIT        (1 << 0)

/* Default register values (taken from the widely used 2.2" 176x220 module init sequence) */
#define ILI9225_DRV_OUT_DEFAULT     0x011C  /* SS=1, NL=0x1C (220 lines) */
#define ILI9225_ENTRY_DEFAULT       0x0030  /* ID1=ID0=1, AM=0, BGR set from panel config */
#define ILI9225_DISP_ON_DEFAULT     0x1017  /* TEMON, GON, REV, D1, D0 */
#define ILI9225_PWR1_DEFAULT        0x0800  /* SAP */

static esp_err_t panel_ili9225_del(esp_lcd_panel_t *panel);
static esp_err_t panel_ili9225_reset(esp_lcd_panel_t *panel);
static esp_err_t panel_ili9225_init(esp_lcd_panel_t *panel);
static esp_err_t panel_ili9225_draw_bitmap(esp_lcd_panel_t *panel, int x_start, int y_start, int x_end, int y_end,
        const void *color_data);
static esp_err_t panel_ili9225_invert_color(esp_lcd_panel_t *panel, bool invert_color_data);
static esp_err_t panel_ili9225_mirror(esp_lcd_panel_t *panel, bool mirror_x, bool mirror_y);
static esp_err_t panel_ili9225_swap_xy(esp_lcd_panel_t *panel, bool swap_axes);
static esp_err_t panel_ili9225_set_gap(esp_lcd_panel_t *panel, int x_gap, int y_gap);
static esp_err_t panel_ili9225_disp_on_off(esp_lcd_panel_t *panel, bool on_off);
static esp_err_t panel_ili9225_disp_sleep(esp_lcd_panel_t *panel, bool sleep);

typedef struct {
    esp_lcd_panel_t base;
    esp_lcd_panel_io_handle_t io;
    int reset_gpio_num;
    bool reset_level;
    int x_gap;
    int y_gap;
    uint8_t fb_bits_per_pixel;
    bool swap_xy;
    bool mirror_x;
    bool mirror_y;
    bool invert;
    bool disp_on;
    uint16_t entry_base;    // R03h without the ID1/ID0/AM bits (those are managed per draw)
    uint16_t entry_cur;     // last value written to R03h, to skip redundant writes
    uint16_t disp_on_val;   // R07h value used for "display on" (REV toggled by invert_color)
    uint16_t pwr1_val;      // R10h value used when not in standby
    const ili9225_lcd_init_cmd_t *init_cmds;
    uint16_t init_cmds_size;
} ili9225_panel_t;

static esp_err_t ili9225_write_param(esp_lcd_panel_io_handle_t io, int reg, const void *data, size_t len)
{
    ESP_RETURN_ON_ERROR(esp_lcd_panel_io_tx_param(io, reg, NULL, 0), TAG, "select register failed");
    return esp_lcd_panel_io_tx_param(io, -1, data, len);
}

static esp_err_t ili9225_write_reg(esp_lcd_panel_io_handle_t io, uint8_t reg, uint16_t val)
{
    return ili9225_write_param(io, reg, (uint8_t[]) {
        (val >> 8) & 0xFF, val & 0xFF
    }, 2);
}

esp_err_t esp_lcd_new_panel_ili9225(const esp_lcd_panel_io_handle_t io,
                                    const esp_lcd_panel_dev_config_t *panel_dev_config, esp_lcd_panel_handle_t *ret_panel)
{
    esp_err_t ret = ESP_OK;
    ili9225_panel_t *ili9225 = NULL;
    gpio_config_t io_conf = { 0 };

    ESP_GOTO_ON_FALSE(io && panel_dev_config && ret_panel, ESP_ERR_INVALID_ARG, err, TAG, "invalid argument");
    ili9225 = (ili9225_panel_t *)calloc(1, sizeof(ili9225_panel_t));
    ESP_GOTO_ON_FALSE(ili9225, ESP_ERR_NO_MEM, err, TAG, "no mem for ili9225 panel");

    if (panel_dev_config->reset_gpio_num >= 0) {
        io_conf.mode = GPIO_MODE_OUTPUT;
        io_conf.pin_bit_mask = 1ULL << panel_dev_config->reset_gpio_num;
        ESP_GOTO_ON_ERROR(gpio_config(&io_conf), err, TAG, "configure GPIO for RST line failed");
    }

    ili9225->entry_base = ILI9225_ENTRY_DEFAULT & ~ILI9225_ENTRY_DIR_MASK;
#if ESP_IDF_VERSION < ESP_IDF_VERSION_VAL(6, 0, 0)
    switch (panel_dev_config->rgb_endian) {
    case LCD_RGB_ENDIAN_RGB:
        break;
    case LCD_RGB_ENDIAN_BGR:
        ili9225->entry_base |= ILI9225_ENTRY_BGR_BIT;
        break;
    default:
        ESP_GOTO_ON_FALSE(false, ESP_ERR_NOT_SUPPORTED, err, TAG, "unsupported rgb endian");
        break;
    }
#else
    switch (panel_dev_config->rgb_ele_order) {
    case LCD_RGB_ELEMENT_ORDER_RGB:
        break;
    case LCD_RGB_ELEMENT_ORDER_BGR:
        ili9225->entry_base |= ILI9225_ENTRY_BGR_BIT;
        break;
    default:
        ESP_GOTO_ON_FALSE(false, ESP_ERR_NOT_SUPPORTED, err, TAG, "unsupported rgb element order");
        break;
    }
#endif

    switch (panel_dev_config->bits_per_pixel) {
    case 16: // RGB565
        ili9225->fb_bits_per_pixel = 16;
        break;
    default:
        ESP_GOTO_ON_FALSE(false, ESP_ERR_NOT_SUPPORTED, err, TAG, "unsupported pixel width");
        break;
    }

    ili9225->io = io;
    ili9225->reset_gpio_num = panel_dev_config->reset_gpio_num;
    ili9225->reset_level = panel_dev_config->flags.reset_active_high;
    ili9225->disp_on_val = ILI9225_DISP_ON_DEFAULT;
    ili9225->pwr1_val = ILI9225_PWR1_DEFAULT;
    ili9225->entry_cur = 0xFFFF; // force first write
    if (panel_dev_config->vendor_config) {
        ili9225->init_cmds = ((ili9225_vendor_config_t *)panel_dev_config->vendor_config)->init_cmds;
        ili9225->init_cmds_size = ((ili9225_vendor_config_t *)panel_dev_config->vendor_config)->init_cmds_size;
    }
    ili9225->base.del = panel_ili9225_del;
    ili9225->base.reset = panel_ili9225_reset;
    ili9225->base.init = panel_ili9225_init;
    ili9225->base.draw_bitmap = panel_ili9225_draw_bitmap;
    ili9225->base.invert_color = panel_ili9225_invert_color;
    ili9225->base.set_gap = panel_ili9225_set_gap;
    ili9225->base.mirror = panel_ili9225_mirror;
    ili9225->base.swap_xy = panel_ili9225_swap_xy;
    ili9225->base.disp_on_off = panel_ili9225_disp_on_off;
    ili9225->base.disp_sleep = panel_ili9225_disp_sleep;
    *ret_panel = &(ili9225->base);
    ESP_LOGD(TAG, "new ili9225 panel @%p", ili9225);

    ESP_LOGI(TAG, "LCD panel create success, version: %d.%d.%d", ESP_LCD_ILI9225_VER_MAJOR, ESP_LCD_ILI9225_VER_MINOR,
             ESP_LCD_ILI9225_VER_PATCH);

    return ESP_OK;

err:
    if (ili9225) {
        if (panel_dev_config->reset_gpio_num >= 0) {
            gpio_reset_pin(panel_dev_config->reset_gpio_num);
        }
        free(ili9225);
    }
    return ret;
}

static esp_err_t panel_ili9225_del(esp_lcd_panel_t *panel)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);

    if (ili9225->reset_gpio_num >= 0) {
        gpio_reset_pin(ili9225->reset_gpio_num);
    }
    ESP_LOGD(TAG, "del ili9225 panel @%p", ili9225);
    free(ili9225);
    return ESP_OK;
}

static esp_err_t panel_ili9225_reset(esp_lcd_panel_t *panel)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);

    // The ILI9225 has no software reset command, so only a hardware reset is possible
    if (ili9225->reset_gpio_num >= 0) {
        gpio_set_level(ili9225->reset_gpio_num, !ili9225->reset_level);
        vTaskDelay(pdMS_TO_TICKS(1));
        gpio_set_level(ili9225->reset_gpio_num, ili9225->reset_level);
        vTaskDelay(pdMS_TO_TICKS(10));
        gpio_set_level(ili9225->reset_gpio_num, !ili9225->reset_level);
        vTaskDelay(pdMS_TO_TICKS(50)); // wait for the oscillator to settle
    } else {
        ESP_LOGW(TAG, "no reset GPIO, ILI9225 has no software reset; relying on power-on reset");
    }
    ili9225->entry_cur = 0xFFFF;
    ili9225->disp_on = false;

    return ESP_OK;
}

static const ili9225_lcd_init_cmd_t vendor_specific_init_default[] = {
//  {reg, { value_hi, value_lo }, data_size, delay_ms}
    /* Power off everything first */
    {ILI9225_REG_POWER_CTRL1, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_POWER_CTRL2, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_POWER_CTRL3, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_POWER_CTRL4, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_POWER_CTRL5, (uint8_t []){0x00, 0x00}, 2, 40},
    /* Power-on sequence */
    {ILI9225_REG_POWER_CTRL2, (uint8_t []){0x00, 0x18}, 2, 0},  /* APON, PON, AON, VCI1EN, VC */
    {ILI9225_REG_POWER_CTRL3, (uint8_t []){0x61, 0x21}, 2, 0},  /* BT, DC1, DC2, DC3 */
    {ILI9225_REG_POWER_CTRL4, (uint8_t []){0x00, 0x6F}, 2, 0},  /* GVDD */
    {ILI9225_REG_POWER_CTRL5, (uint8_t []){0x49, 0x5F}, 2, 0},  /* VCOMH / VCOML */
    {ILI9225_REG_POWER_CTRL1, (uint8_t []){0x08, 0x00}, 2, 10}, /* SAP */
    {ILI9225_REG_POWER_CTRL2, (uint8_t []){0x10, 0x3B}, 2, 50},
    /* Display / timing */
    {ILI9225_REG_LCD_AC_DRIVING_CTRL, (uint8_t []){0x01, 0x00}, 2, 0}, /* 1-line inversion */
    {ILI9225_REG_DISP_CTRL1, (uint8_t []){0x00, 0x00}, 2, 0},          /* display off */
    {ILI9225_REG_BLANK_PERIOD_CTRL1, (uint8_t []){0x08, 0x08}, 2, 0},  /* back / front porch */
    {ILI9225_REG_FRAME_CYCLE_CTRL, (uint8_t []){0x11, 0x00}, 2, 0},
    {ILI9225_REG_INTERFACE_CTRL, (uint8_t []){0x00, 0x00}, 2, 0},      /* CPU interface */
    {ILI9225_REG_OSC_CTRL, (uint8_t []){0x0D, 0x01}, 2, 0},
    {ILI9225_REG_VCI_RECYCLING, (uint8_t []){0x00, 0x20}, 2, 0},
    {ILI9225_REG_RAM_ADDR_SET1, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_RAM_ADDR_SET2, (uint8_t []){0x00, 0x00}, 2, 0},
    /* GRAM area / scrolling */
    {ILI9225_REG_GATE_SCAN_CTRL, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_VERT_SCROLL_CTRL1, (uint8_t []){0x00, 0xDB}, 2, 0},
    {ILI9225_REG_VERT_SCROLL_CTRL2, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_VERT_SCROLL_CTRL3, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_PARTIAL_DRIVING_POS1, (uint8_t []){0x00, 0xDB}, 2, 0},
    {ILI9225_REG_PARTIAL_DRIVING_POS2, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_HORIZ_WINDOW_ADDR1, (uint8_t []){0x00, 0xAF}, 2, 0},
    {ILI9225_REG_HORIZ_WINDOW_ADDR2, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_VERT_WINDOW_ADDR1, (uint8_t []){0x00, 0xDB}, 2, 0},
    {ILI9225_REG_VERT_WINDOW_ADDR2, (uint8_t []){0x00, 0x00}, 2, 0},
    /* Gamma curve */
    {ILI9225_REG_GAMMA_CTRL1, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL2, (uint8_t []){0x08, 0x08}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL3, (uint8_t []){0x08, 0x0A}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL4, (uint8_t []){0x00, 0x0A}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL5, (uint8_t []){0x0A, 0x08}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL6, (uint8_t []){0x08, 0x08}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL7, (uint8_t []){0x00, 0x00}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL8, (uint8_t []){0x0A, 0x00}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL9, (uint8_t []){0x07, 0x10}, 2, 0},
    {ILI9225_REG_GAMMA_CTRL10, (uint8_t []){0x07, 0x10}, 2, 0},
};

static uint16_t ili9225_cmd_val(const ili9225_lcd_init_cmd_t *cmd)
{
    const uint8_t *d = (const uint8_t *)cmd->data;
    if (!d || cmd->data_bytes < 2) {
        return 0;
    }
    return ((uint16_t)d[0] << 8) | d[1];
}

static esp_err_t panel_ili9225_init(esp_lcd_panel_t *panel)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    esp_lcd_panel_io_handle_t io = ili9225->io;

    const ili9225_lcd_init_cmd_t *init_cmds = NULL;
    uint16_t init_cmds_size = 0;
    if (ili9225->init_cmds) {
        init_cmds = ili9225->init_cmds;
        init_cmds_size = ili9225->init_cmds_size;
    } else {
        init_cmds = vendor_specific_init_default;
        init_cmds_size = sizeof(vendor_specific_init_default) / sizeof(ili9225_lcd_init_cmd_t);
    }

    bool is_cmd_overwritten = false;
    for (int i = 0; i < init_cmds_size; i++) {
        // Check if the command has been used or conflicts with the internal
        switch (init_cmds[i].cmd) {
        case ILI9225_REG_ENTRY_MODE:
            is_cmd_overwritten = true;
            ili9225->entry_base = ili9225_cmd_val(&init_cmds[i]) & ~ILI9225_ENTRY_DIR_MASK;
            break;
        case ILI9225_REG_DRIVER_OUTPUT_CTRL:
            is_cmd_overwritten = true;
            break;
        default:
            is_cmd_overwritten = false;
            break;
        }

        if (is_cmd_overwritten) {
            ESP_LOGW(TAG, "The %02Xh register is managed by the driver and will be overwritten by external initialization sequence",
                     init_cmds[i].cmd);
        }

        ESP_RETURN_ON_ERROR(ili9225_write_param(io, init_cmds[i].cmd, init_cmds[i].data, init_cmds[i].data_bytes), TAG,
                            "send command failed");
        vTaskDelay(pdMS_TO_TICKS(init_cmds[i].delay_ms));
    }

    // Registers managed by the driver. Driver output control is only written if the user didn't supply it.
    bool user_drv_out = false;
    for (int i = 0; i < init_cmds_size; i++) {
        if (init_cmds[i].cmd == ILI9225_REG_DRIVER_OUTPUT_CTRL) {
            user_drv_out = true;
        }
    }
    if (!user_drv_out) {
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_DRIVER_OUTPUT_CTRL, ILI9225_DRV_OUT_DEFAULT), TAG,
                            "send command failed");
    }
    ili9225->entry_cur = ili9225->entry_base | ILI9225_ENTRY_ID1_BIT | ILI9225_ENTRY_ID0_BIT;
    ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_ENTRY_MODE, ili9225->entry_cur), TAG, "send command failed");
    ili9225->disp_on = false;
    ESP_LOGD(TAG, "send init commands success");

    return ESP_OK;
}

static esp_err_t panel_ili9225_draw_bitmap(esp_lcd_panel_t *panel, int x_start, int y_start, int x_end, int y_end,
        const void *color_data)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    assert((x_start < x_end) && (y_start < y_end) && "start position must be smaller than end position");
    esp_lcd_panel_io_handle_t io = ili9225->io;

    x_start += ili9225->x_gap;
    x_end += ili9225->x_gap;
    y_start += ili9225->y_gap;
    y_end += ili9225->y_gap;

    /*
     * The ILI9225 has no MADCTL-style address remapping, so swap/mirror are done here:
     * the user window is mapped into native GRAM coordinates, and the entry mode
     * (ID1/ID0/AM) is set so that the incoming row-major pixel stream lands correctly.
     */
    int h0, h1, v0, v1; // native horizontal (0..175) and vertical (0..219), end exclusive
    if (ili9225->swap_xy) {
        h0 = y_start;
        h1 = y_end;
        v0 = x_start;
        v1 = x_end;
    } else {
        h0 = x_start;
        h1 = x_end;
        v0 = y_start;
        v1 = y_end;
    }
    bool flip_h = ili9225->swap_xy ? ili9225->mirror_y : ili9225->mirror_x;
    bool flip_v = ili9225->swap_xy ? ili9225->mirror_x : ili9225->mirror_y;
    if (flip_h) {
        int t = h0;
        h0 = ILI9225_H_RES - h1;
        h1 = ILI9225_H_RES - t;
    }
    if (flip_v) {
        int t = v0;
        v0 = ILI9225_V_RES - v1;
        v1 = ILI9225_V_RES - t;
    }
    ESP_RETURN_ON_FALSE(h0 >= 0 && v0 >= 0 && h1 <= ILI9225_H_RES && v1 <= ILI9225_V_RES, ESP_ERR_INVALID_ARG, TAG,
                        "draw area out of panel range");

    uint16_t entry = ili9225->entry_base;
    if (!flip_h) {
        entry |= ILI9225_ENTRY_ID0_BIT;
    }
    if (!flip_v) {
        entry |= ILI9225_ENTRY_ID1_BIT;
    }
    if (ili9225->swap_xy) {
        entry |= ILI9225_ENTRY_AM_BIT;
    }
    if (entry != ili9225->entry_cur) {
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_ENTRY_MODE, entry), TAG, "send command failed");
        ili9225->entry_cur = entry;
    }

    // define an area of frame memory where MCU can access
    ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_HORIZ_WINDOW_ADDR1, h1 - 1), TAG, "send command failed");
    ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_HORIZ_WINDOW_ADDR2, h0), TAG, "send command failed");
    ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_VERT_WINDOW_ADDR1, v1 - 1), TAG, "send command failed");
    ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_VERT_WINDOW_ADDR2, v0), TAG, "send command failed");
    // start address is the corner the address counter begins from
    ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_RAM_ADDR_SET1, flip_h ? h1 - 1 : h0), TAG,
                        "send command failed");
    ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_RAM_ADDR_SET2, flip_v ? v1 - 1 : v0), TAG,
                        "send command failed");

    // transfer frame buffer
    size_t len = (x_end - x_start) * (y_end - y_start) * ili9225->fb_bits_per_pixel / 8;
    ESP_RETURN_ON_ERROR(esp_lcd_panel_io_tx_param(io, ILI9225_REG_GRAM_DATA, NULL, 0), TAG, "select GRAM failed");
    ESP_RETURN_ON_ERROR(esp_lcd_panel_io_tx_color(io, -1, color_data, len), TAG,
                        "send color data failed");

    return ESP_OK;
}

static uint16_t ili9225_disp_val(ili9225_panel_t *ili9225)
{
    // Common ILI9225 modules show correct colours with REV=1, so "invert" clears it
    uint16_t val = ili9225->disp_on_val;
    if (ili9225->invert) {
        val ^= ILI9225_DISP_REV_BIT;
    }
    return val;
}

static esp_err_t panel_ili9225_invert_color(esp_lcd_panel_t *panel, bool invert_color_data)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    ili9225->invert = invert_color_data;
    if (ili9225->disp_on) {
        ESP_RETURN_ON_ERROR(ili9225_write_reg(ili9225->io, ILI9225_REG_DISP_CTRL1, ili9225_disp_val(ili9225)), TAG,
                            "send command failed");
    }
    return ESP_OK;
}

static esp_err_t panel_ili9225_mirror(esp_lcd_panel_t *panel, bool mirror_x, bool mirror_y)
{
    // Applied on the next draw_bitmap() call; existing GRAM content is not moved
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    ili9225->mirror_x = mirror_x;
    ili9225->mirror_y = mirror_y;
    return ESP_OK;
}

static esp_err_t panel_ili9225_swap_xy(esp_lcd_panel_t *panel, bool swap_axes)
{
    // Applied on the next draw_bitmap() call; existing GRAM content is not moved
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    ili9225->swap_xy = swap_axes;
    return ESP_OK;
}

static esp_err_t panel_ili9225_set_gap(esp_lcd_panel_t *panel, int x_gap, int y_gap)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    ili9225->x_gap = x_gap;
    ili9225->y_gap = y_gap;
    return ESP_OK;
}

static esp_err_t panel_ili9225_disp_on_off(esp_lcd_panel_t *panel, bool on_off)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    esp_lcd_panel_io_handle_t io = ili9225->io;

    if (on_off) {
        // Datasheet display-on sequence: enable gate output first, then the source output
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_DISP_CTRL1, 0x0012), TAG, "send command failed");
        vTaskDelay(pdMS_TO_TICKS(50));
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_DISP_CTRL1, ili9225_disp_val(ili9225)), TAG,
                            "send command failed");
    } else {
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_DISP_CTRL1, 0x0000), TAG, "send command failed");
    }
    ili9225->disp_on = on_off;
    return ESP_OK;
}

static esp_err_t panel_ili9225_disp_sleep(esp_lcd_panel_t *panel, bool sleep)
{
    ili9225_panel_t *ili9225 = __containerof(panel, ili9225_panel_t, base);
    esp_lcd_panel_io_handle_t io = ili9225->io;

    if (sleep) {
        // The display must be off before entering standby
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_DISP_CTRL1, 0x0000), TAG, "send command failed");
        vTaskDelay(pdMS_TO_TICKS(50));
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_POWER_CTRL1, ili9225->pwr1_val | ILI9225_PWR1_STB_BIT), TAG,
                            "send command failed");
    } else {
        ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_POWER_CTRL1, ili9225->pwr1_val), TAG, "send command failed");
        vTaskDelay(pdMS_TO_TICKS(50));
        if (ili9225->disp_on) {
            ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_DISP_CTRL1, 0x0012), TAG, "send command failed");
            vTaskDelay(pdMS_TO_TICKS(50));
            ESP_RETURN_ON_ERROR(ili9225_write_reg(io, ILI9225_REG_DISP_CTRL1, ili9225_disp_val(ili9225)), TAG,
                                "send command failed");
        }
    }
    vTaskDelay(pdMS_TO_TICKS(120));

    return ESP_OK;
}
