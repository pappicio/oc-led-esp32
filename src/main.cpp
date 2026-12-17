/* OpenCreator LED for ESP32 (oc-led-esp32)
 *
 * The oc-wled engine (src/engine, plain C) runs on the board: it follows the printer through Moonraker and
 * drives a WS2812-type strip directly with the RMT peripheral. The same board serves the settings page,
 * the Studio (sequence editor) and the device page.
 *
 * This file is the platform part: Wi-Fi (with a setup access point), mDNS name, LittleFS with the pages,
 * the strip output, firmware update over the web (/update), and the hooks the engine calls (ocled.h).
 */
#include <Arduino.h>
#include <DNSServer.h>
#include <ESPmDNS.h>
#include <LittleFS.h>
#include <Preferences.h>
#include <WebServer.h>
#include <Update.h>
#include <WiFi.h>
#include <lwip/sockets.h>
#include <esp32-hal-rmt.h>
#include <sys/stat.h>

#include "embedded_files.h"
#include "ocled.h"

#ifndef OCLED_DEFAULT_PIN
#define OCLED_DEFAULT_PIN 16
#endif
#define FW_BUILD __DATE__ " " __TIME__
#define FS_ROOT "/littlefs"
#define WEB_PORT 80

static Preferences prefs;
static String g_hostname = "opencreatorled";
static bool g_ap_mode = false;
static DNSServer dns;
static WebServer setup_server(80);
static volatile uint32_t restart_at = 0;

/* ------------------------------------------------------------ strip (RMT, WS2812 timing at 10 MHz) */

static SemaphoreHandle_t led_mu;
static int led_pin = -1;
static uint8_t led_map[3] = {1, 0, 2}; /* index into r,g,b for the 1st, 2nd, 3rd byte sent: GRB */
static rmt_data_t *led_buf = nullptr;
static size_t led_buf_n = 0;

static void led_set_order(const char *order)
{
    static const char *names[] = {"rgb", "rbg", "grb", "gbr", "brg", "bgr"};
    static const uint8_t maps[6][3] = {{0, 1, 2}, {0, 2, 1}, {1, 0, 2}, {1, 2, 0}, {2, 0, 1}, {2, 1, 0}};
    for (int k = 0; k < 6; k++)
        if (order && !strcmp(order, names[k])) { memcpy(led_map, maps[k], 3); return; }
    memcpy(led_map, maps[2], 3);
}

extern "C" void ocled_apply_config(double pin, const char *order)
{
    int p = (int)pin;
    xSemaphoreTake(led_mu, portMAX_DELAY);
    led_set_order(order);
    if (p != led_pin) {
        if (led_pin >= 0) rmtDeinit(led_pin);
        led_pin = -1;
        if (p >= 0 && GPIO_IS_VALID_OUTPUT_GPIO(p) && rmtInit(p, RMT_TX_MODE, RMT_MEM_NUM_BLOCKS_1, 10000000)) {
            led_pin = p;
            Serial.printf("[oc-led] strip on GPIO %d, order %s\n", p, order ? order : "grb");
        } else Serial.printf("[oc-led] GPIO %d cannot drive the strip\n", p);
    }
    xSemaphoreGive(led_mu);
}

extern "C" void ocled_show(const unsigned char *rgb, int n)
{
    xSemaphoreTake(led_mu, portMAX_DELAY);
    if (led_pin < 0 || n <= 0) { xSemaphoreGive(led_mu); return; }
    size_t need = (size_t)n * 24;
    if (need > led_buf_n) {
        free(led_buf);
        led_buf = (rmt_data_t *)malloc(need * sizeof(rmt_data_t));
        led_buf_n = led_buf ? need : 0;
        if (!led_buf) { xSemaphoreGive(led_mu); return; }
    }
    rmt_data_t *d = led_buf;
    for (int i = 0; i < n; i++) {
        const unsigned char *px = rgb + i * 3;
        for (int c = 0; c < 3; c++) {
            uint8_t v = px[led_map[c]];
            for (int b = 7; b >= 0; b--, d++) {
                bool one = (v >> b) & 1;
                d->level0 = 1;
                d->duration0 = one ? 8 : 4;   /* 0.8 us / 0.4 us high */
                d->level1 = 0;
                d->duration1 = one ? 5 : 9;   /* 0.5 us / 0.9 us low */
            }
        }
    }
    rmtWrite(led_pin, led_buf, need, 100);
    xSemaphoreGive(led_mu);
}

extern "C" int ocled_default_pin(void) { return OCLED_DEFAULT_PIN; }
extern "C" int ocled_moon_port(void) { return 7125; }

extern "C" void ocled_device_info(Json *o)
{
    jset(o, "name", jstr("OpenCreator LED"));
    jset(o, "hostname", jstr(g_hostname.c_str()));
    jset(o, "ip", jstr(WiFi.localIP().toString().c_str()));
    jset(o, "ssid", jstr(WiFi.SSID().c_str()));
    jset(o, "rssi", jint(WiFi.RSSI()));
    jset(o, "pin", jint(led_pin));
    jset(o, "heap", jint(ESP.getFreeHeap()));
    jset(o, "psram", jint(ESP.getFreePsram()));
    jset(o, "uptime_s", jint((long long)(millis() / 1000)));
    jset(o, "build", jstr(FW_BUILD));
    jset(o, "chip", jstr(ESP.getChipModel()));
}

static bool valid_hostname(const String &h)
{
    if (h.length() < 1 || h.length() > 31) return false;
    for (char c : h)
        if (!(isdigit((unsigned char)c) || (c >= 'a' && c <= 'z') || c == '-')) return false;
    return h[0] != '-';
}

extern "C" Json *ocled_device_post(const char *action, const Json *data, char *err, size_t esz)
{
    Json *r;
    if (!strcmp(action, "wifi")) {
        const Json *s = jget(data, "ssid"), *p = jget(data, "pass");
        if (!s || s->t != J_STR || !s->s[0] || strlen(s->s) > 32) { snprintf(err, esz, "invalid network name"); return NULL; }
        if (p && (p->t != J_STR || strlen(p->s) > 63)) { snprintf(err, esz, "invalid password"); return NULL; }
        prefs.putString("ssid", s->s);
        prefs.putString("pass", p ? p->s : "");
    } else if (!strcmp(action, "hostname")) {
        const Json *n = jget(data, "name");
        if (!n || n->t != J_STR || !valid_hostname(n->s)) { snprintf(err, esz, "use 1-31 lowercase letters, digits or -"); return NULL; }
        prefs.putString("host", n->s);
    } else if (strcmp(action, "restart") != 0) {
        return NULL;
    }
    restart_at = millis() + 1200; /* after the reply has left */
    r = jobj();
    jset(r, "ok", jbool(1));
    jset(r, "restarting", jbool(1));
    return r;
}

/* ------------------------------------------------------------ firmware update (POST /update, raw image) */

extern "C" int ocled_ota(int fd, long len, const unsigned char *head, size_t hlen, char *err, size_t esz)
{
    static uint8_t buf[4096];
    long done = 0;
    if (len < 1024 || (hlen && head[0] != 0xE9)) { snprintf(err, esz, "not an ESP32 firmware image (.bin)"); goto drain; }
    if (!Update.begin((size_t)len, U_FLASH)) { snprintf(err, esz, "%s", Update.errorString()); goto drain; }
    if (hlen && Update.write((uint8_t *)head, hlen) != hlen) { snprintf(err, esz, "%s", Update.errorString()); Update.abort(); goto drain; }
    done = (long)hlen;
    while (done < len) {
        int want = (int)(len - done < (long)sizeof(buf) ? len - done : (long)sizeof(buf));
        int r = recv(fd, buf, want, 0);
        if (r <= 0) { snprintf(err, esz, "upload cut short (%ld of %ld bytes)", done, len); Update.abort(); return -1; }
        if (done == 0 && buf[0] != 0xE9) { snprintf(err, esz, "not an ESP32 firmware image (.bin)"); Update.abort(); goto drain; }
        if (Update.write(buf, (size_t)r) != (size_t)r) { snprintf(err, esz, "%s", Update.errorString()); Update.abort(); goto drain; }
        done += r;
    }
    if (!Update.end(true)) { snprintf(err, esz, "%s", Update.errorString()); return -1; }
    Serial.printf("[oc-led] firmware updated (%ld bytes), restarting\n", len);
    restart_at = millis() + 1500;
    return 0;
drain: /* read the rest, so the browser gets the answer */
    while (done < len) {
        int r = recv(fd, buf, sizeof(buf), 0);
        if (r <= 0) break;
        done += r;
    }
    return -1;
}

/* ------------------------------------------------------------ pages and built-in effects on LittleFS */

static void mkdirs(const char *path)
{
    char tmp[200];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char *p = tmp + 1; *p; p++)
        if (*p == '/') { *p = 0; mkdir(tmp, 0755); *p = '/'; }
    mkdir(tmp, 0755);
}

static void install_files(void)
{
    char marker[] = FS_ROOT "/root/.hash";
    char have[64] = "";
    FILE *f = fopen(marker, "r");
    if (f) { size_t n = fread(have, 1, sizeof(have) - 1, f); have[n] = 0; fclose(f); }
    if (!strcmp(have, EMB_HASH)) return;
    Serial.println("[oc-led] installing pages and built-in effects");
    mkdirs(FS_ROOT "/root/web");
    mkdirs(FS_ROOT "/root/effects/builtin");
    mkdirs(FS_ROOT "/data");
    for (size_t k = 0; k < EMB_COUNT; k++) {
        char path[200];
        snprintf(path, sizeof(path), FS_ROOT "/root/%s", EMB_FILES[k].path);
        FILE *o = fopen(path, "w");
        if (!o) { Serial.printf("[oc-led] cannot write %s\n", path); continue; }
        fwrite(EMB_FILES[k].data, 1, EMB_FILES[k].len, o);
        fclose(o);
    }
    f = fopen(marker, "w");
    if (f) { fputs(EMB_HASH, f); fclose(f); }
}

/* ------------------------------------------------------------ Wi-Fi setup access point */

static String ap_name(void)
{
    char n[20];
    snprintf(n, sizeof(n), "OC-LED-%04X", (unsigned)(ESP.getEfuseMac() & 0xffff));
    return n;
}

static String html_escape(const String &s)
{
    String o;
    for (char c : s) {
        if (c == '<') o += "&lt;"; else if (c == '>') o += "&gt;"; else if (c == '&') o += "&amp;";
        else if (c == '"') o += "&quot;"; else o += c;
    }
    return o;
}

static void setup_page(void)
{
    int n = WiFi.scanNetworks();
    String opts;
    for (int i = 0; i < n; i++)
        opts += "<option value=\"" + html_escape(WiFi.SSID(i)) + "\">" + html_escape(WiFi.SSID(i)) + " (" + WiFi.RSSI(i) + " dBm)</option>";
    String page =
        "<!DOCTYPE html><html><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
        "<title>OC LED setup</title><style>body{font:15px system-ui;background:#0d1117;color:#e5e7eb;max-width:420px;margin:30px auto;padding:0 14px}"
        "input,select,button{font:inherit;width:100%;margin:6px 0 12px;padding:9px;border-radius:6px;border:1px solid #2d3745;background:#0f141b;color:#e5e7eb}"
        "button{background:#3487e8;border-color:#3487e8;color:#fff}</style></head><body><h2>OpenCreator LED</h2>"
        "<p>Connect the device to your Wi-Fi (the same network as the printer).</p><form method=post action=/save>"
        "<label>Network</label><select onchange=\"ssid.value=this.value\"><option value=''>choose…</option>" + opts + "</select>"
        "<input name=ssid id=ssid placeholder='or type the network name' required maxlength=32>"
        "<label>Password</label><input name=pass type=password maxlength=63>"
        "<label>Name on the network</label><input name=host value='" + html_escape(g_hostname) + "' maxlength=31>"
        "<button>Save and restart</button></form></body></html>";
    setup_server.send(200, "text/html", page);
}

static void start_setup_ap(void)
{
    g_ap_mode = true;
    WiFi.mode(WIFI_AP_STA);
    WiFi.softAP(ap_name().c_str()); /* open network, like Tasmota: only for the first setup */
    dns.start(53, "*", WiFi.softAPIP());
    setup_server.on("/", HTTP_GET, setup_page);
    setup_server.on("/save", HTTP_POST, []() {
        String ssid = setup_server.arg("ssid"), pass = setup_server.arg("pass"), host = setup_server.arg("host");
        if (!ssid.length() || ssid.length() > 32 || pass.length() > 63) { setup_server.send(400, "text/plain", "invalid"); return; }
        prefs.putString("ssid", ssid);
        prefs.putString("pass", pass);
        if (valid_hostname(host)) prefs.putString("host", host);
        setup_server.send(200, "text/html", "<p style='font:16px system-ui'>Saved. The device restarts and joins <b>" + html_escape(ssid) +
                                                "</b>.<br>Then open <b>http://" + html_escape(valid_hostname(host) ? host : g_hostname) + ".local</b></p>");
        restart_at = millis() + 1500;
    });
    setup_server.onNotFound([]() { setup_server.sendHeader("Location", "http://192.168.4.1/"); setup_server.send(302); });
    setup_server.begin();
    Serial.printf("[oc-led] open setup network %s, page at http://192.168.4.1\n", ap_name().c_str());
}

static bool join_wifi(uint32_t timeout_ms)
{
    String ssid = prefs.getString("ssid", ""), pass = prefs.getString("pass", "");
    if (!ssid.length()) return false;
    WiFi.mode(WIFI_STA);
    WiFi.setHostname(g_hostname.c_str());
    WiFi.setAutoReconnect(true);
    WiFi.setSleep(false); /* steady latency for Moonraker polling */
    WiFi.begin(ssid.c_str(), pass.c_str());
    Serial.printf("[oc-led] joining %s", ssid.c_str());
    uint32_t t0 = millis();
    while (WiFi.status() != WL_CONNECTED && millis() - t0 < timeout_ms) { delay(300); Serial.print("."); }
    Serial.println();
    return WiFi.status() == WL_CONNECTED;
}

/* ESP-IDF's libc has no nanosleep(): the engine's sleeps go through FreeRTOS */
extern "C" int nanosleep(const struct timespec *req, struct timespec *rem)
{
    uint64_t us = (uint64_t)req->tv_sec * 1000000ULL + (uint64_t)req->tv_nsec / 1000ULL;
    if (us >= 1000) vTaskDelay(pdMS_TO_TICKS((us + 500) / 1000) ? pdMS_TO_TICKS((us + 500) / 1000) : 1);
    else if (us) delayMicroseconds((uint32_t)us);
    if (rem) rem->tv_sec = rem->tv_nsec = 0;
    return 0;
}

/* ------------------------------------------------------------ engine task */

static void engine_task(void *)
{
    ocled_daemon_run(FS_ROOT "/data", FS_ROOT "/root", WEB_PORT);
    vTaskDelete(nullptr);
}

void setup()
{
    Serial.begin(115200);
    delay(300);
    led_mu = xSemaphoreCreateMutex();
    prefs.begin("ocled", false);
    String h = prefs.getString("host", "opencreatorled");
    if (valid_hostname(h)) g_hostname = h;
    Serial.printf("\n[oc-led] OpenCreator LED, build %s\n", FW_BUILD);

    if (!LittleFS.begin(true, FS_ROOT)) Serial.println("[oc-led] LittleFS mount failed");
    install_files();

    if (!join_wifi(30000)) {
        start_setup_ap();
        return;
    }
    Serial.printf("[oc-led] connected: http://%s.local  (%s)\n", g_hostname.c_str(), WiFi.localIP().toString().c_str());
    if (MDNS.begin(g_hostname.c_str())) MDNS.addService("http", "tcp", WEB_PORT);
    /* the engine starts its own threads (pthreads) and serves the pages on port 80 */
    xTaskCreate(engine_task, "oc-led-web", 12 * 1024, nullptr, 2, nullptr);
}

void loop()
{
    if (g_ap_mode) {
        dns.processNextRequest();
        setup_server.handleClient();
        /* the saved network may come back: retry it every few minutes */
        static uint32_t last_try = millis();
        if (prefs.getString("ssid", "").length() && millis() - last_try > 180000 && !WiFi.softAPgetStationNum()) ESP.restart();
    }
    if (restart_at && (int32_t)(millis() - restart_at) >= 0) ESP.restart();
    delay(5);
}
