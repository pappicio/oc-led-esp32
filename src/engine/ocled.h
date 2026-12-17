/* oc-led-esp32: what the engine (wled.c, C) needs from the platform (main.cpp on the ESP32,
 * test/host_main.c on a PC for the tests). */
#ifndef OCLED_H
#define OCLED_H
#include <stddef.h>
#include "json.h"
#ifdef __cplusplus
extern "C" {
#endif

/* one frame: n LEDs, 3 bytes each (r, g, b), already scaled by the master brightness */
void ocled_show(const unsigned char *rgb, int n);
/* data pin and colour order ("grb", "rgb", "brg", ...) from the settings; called at start and on every change */
void ocled_apply_config(double pin, const char *order);
int ocled_default_pin(void);
int ocled_moon_port(void);
/* extra fields for /api/status: device name, address, Wi-Fi signal, free memory... */
void ocled_device_info(Json *o);

/* POST /api/device/<action>: returns the reply, or NULL (err filled = 400, empty = 404) */
Json *ocled_device_post(const char *action, const Json *data, char *err, size_t esz);

/* POST /update: the firmware image, `len` bytes. `head`/`hlen` were already read with the headers, the rest
 * comes from socket `fd`. 0 = written and verified (the board restarts by itself), else err filled. */
int ocled_ota(int fd, long len, const unsigned char *head, size_t hlen, char *err, size_t esz);

/* the engine: web server on `port`, never returns */
int ocled_daemon_run(const char *data_dir, const char *root_dir, int port);

#ifdef __cplusplus
}
#endif
#endif
