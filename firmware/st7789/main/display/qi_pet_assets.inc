// GIF data embedded by ESP-IDF from assets/qi_pets.
extern const uint8_t kanshan_idle[] asm("_binary_kanshan_idle_gif_start");
extern const uint8_t kanshan_wave[] asm("_binary_kanshan_wave_gif_start");
extern const uint8_t kanshan_speak[] asm("_binary_kanshan_speak_gif_start");
extern const uint8_t kanshan_think[] asm("_binary_kanshan_think_gif_start");
extern const uint8_t kanshan_sleep[] asm("_binary_kanshan_sleep_gif_start");
extern const uint8_t kanshan_play[] asm("_binary_kanshan_play_gif_start");
static const uint8_t* const pet_frames[] = {
    kanshan_idle, kanshan_wave, kanshan_speak, kanshan_think, kanshan_sleep, kanshan_play
};
