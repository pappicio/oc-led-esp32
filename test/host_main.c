/* PC build of the oc-led-esp32 engine, for the tests: the "strip" is sent as WLED DNRGB packets to
 * 127.0.0.1:OCLED_SINK_PORT so a test can capture the frames.
 *   cc -DOCLED -I../src/engine host_main.c ../src/engine/{wled,json,util}.c -lpthread -lm
 *   ./a.out DATA_DIR ROOT_DIR PORT        (OCLED_MOON_PORT: Moonraker port, default 7125) */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include "ocled.h"

static int sock = -1;
static int last_pin = -1;
static char last_order[8];

void ocled_show(const unsigned char *rgb, int n)
{
    struct sockaddr_in sa;
    unsigned char pkt[4 + 3 * 490];
    const char *p = getenv("OCLED_SINK_PORT");
    if (!p) return;
    if (sock < 0) sock = socket(AF_INET, SOCK_DGRAM, 0);
    memset(&sa, 0, sizeof(sa));
    sa.sin_family = AF_INET;
    sa.sin_port = htons((unsigned short)atoi(p));
    inet_pton(AF_INET, "127.0.0.1", &sa.sin_addr);
    if (n > 490) n = 490;
    pkt[0] = 4; pkt[1] = 255; pkt[2] = 0; pkt[3] = 0;
    memcpy(pkt + 4, rgb, (size_t)n * 3);
    sendto(sock, pkt, (size_t)(4 + n * 3), 0, (struct sockaddr *)&sa, sizeof(sa));
}

void ocled_apply_config(double pin, const char *order)
{
    if ((int)pin != last_pin || strcmp(order, last_order)) {
        last_pin = (int)pin;
        snprintf(last_order, sizeof(last_order), "%s", order);
        fprintf(stderr, "[test] strip on pin %d, order %s\n", last_pin, last_order);
    }
}

int ocled_default_pin(void) { return 16; }
int ocled_moon_port(void) { const char *p = getenv("OCLED_MOON_PORT"); return p ? atoi(p) : 7125; }
void ocled_device_info(Json *o) { jset(o, "name", jstr("oc-led (PC test build)")); jset(o, "pin", jint(last_pin)); }

int main(int argc, char **argv)
{
    if (argc < 4) { fprintf(stderr, "usage: %s DATA_DIR ROOT_DIR PORT\n", argv[0]); return 2; }
    return ocled_daemon_run(argv[1], argv[2], atoi(argv[3]));
}

Json *ocled_device_post(const char *action, const Json *data, char *err, size_t esz)
{
    (void)data;
    if (!strcmp(action, "restart")) { Json *r = jobj(); jset(r, "ok", jbool(1)); return r; }
    snprintf(err, esz, "%s", "");
    return NULL;
}

/* PC build: reads the "firmware" and checks it is a whole image (starts with the ESP image magic 0xE9) */
int ocled_ota(int fd, long len, const unsigned char *head, size_t hlen, char *err, size_t esz)
{
    unsigned char buf[4096], first = hlen ? head[0] : 0;
    long got = (long)hlen;
    while (got < len) {
        ssize_t r = recv(fd, buf, sizeof(buf), 0);
        if (r <= 0) break;
        if (got == 0) first = buf[0];
        got += r;
    }
    if (got != len) { snprintf(err, esz, "upload cut short (%ld of %ld bytes)", got, len); return -1; }
    if (first != 0xE9) { snprintf(err, esz, "not an ESP32 firmware image"); return -1; }
    fprintf(stderr, "[test] firmware received: %ld bytes\n", len);
    return 0;
}
