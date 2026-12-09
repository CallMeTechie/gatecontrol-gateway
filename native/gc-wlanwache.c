/*
 * gc-wlanwache – passiver Zähler für den Funk-Sensor des WLAN-Wächters
 * (Hausalarm, Stufe 2 – docs/wlanguard.md).
 *
 * Liest auf einer WLAN-Schnittstelle im Monitor-Modus (AF_PACKET, braucht
 * CAP_NET_RAW) die Radiotap-Kopfzeilen und 802.11-Kopfzeilen und zählt je
 * Sekunde. Es wird NICHTS gespeichert und kein Inhalt ausgegeben: nur Zähler,
 * Signalstärke, Kanal und – für Beacons – der Netzname. Datenframes werden nur
 * angesehen, wenn eine Gerätliste (-s) übergeben ist, und nur als „Gerät ist
 * mit BSSID verbunden“ (für die Suche nach den eigenen Netzen).
 *
 *   B <bssid> <MHz> <kanal> <anzahl> <rssi> <ssid hex|->      Beacons je BSSID
 *   D <bssid> <subtyp> <anzahl> <broadcast> <rssi> <grund>     Deauth (12) / Disassoc (10), BSSID = Adresse 3
 *   S <bssid> <gerät> <MHz> <rssi>                             Datenframe eines Geräts der Liste mit seinem AP
 *   T <unix-sekunde> <frames>                                  Ende einer Sekunde, Frames darin
 *   E <schritt> <errno>                                        Fehler (danach Ende, Code 2/3)
 *
 * rssi: Mittel in dBm, 0 = unbekannt; kanal: aus dem Beacon (DS-Parameter
 * bzw. HT-Operation), sonst aus der Frequenz, 0 = unbekannt.
 *
 * Aufruf:  gc-wlanwache -i <schnittstelle> [-s mac,mac,…]   live
 *          gc-wlanwache -r <datei.pcap>     [-s mac,mac,…]   aufgezeichnet (Linktyp 127, Tests)
 * Schnittstelle weg (Stick abgezogen): „E recv <errno>“, Ende mit Code 3.
 * Keine Abhängigkeiten, statisch gebaut im Dockerfile.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <net/if.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <linux/if_packet.h>
#include <linux/if_ether.h>

#ifndef ARPHRD_IEEE80211_RADIOTAP
#define ARPHRD_IEEE80211_RADIOTAP 803
#endif

#define MAX_B 96
#define MAX_D 64
#define MAX_S 64
#define MAX_STA 32
#define BUF 4096

struct bent { uint8_t bssid[6]; int freq, ch, n; long rsum; int rn; uint8_t ssid[32]; int slen; };
struct dent { uint8_t bssid[6]; int sub, n, bcast; long rsum; int rn; int reason; };
struct sent { uint8_t bssid[6], sta[6]; int freq; int rssi; };

static struct bent btab[MAX_B];
static struct dent dtab[MAX_D];
static struct sent stab[MAX_S];
static int nb, nd, ns;
static uint8_t stations[MAX_STA][6];
static int nsta;
static unsigned long frames;
static volatile sig_atomic_t stop;

static void on_signal(int sig) { (void)sig; stop = 1; }

static uint16_t le16(const uint8_t *p) { return (uint16_t)(p[0] | (p[1] << 8)); }
static uint32_t le32(const uint8_t *p) { return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24); }

static void pmac(const uint8_t *m) {
	printf("%02x:%02x:%02x:%02x:%02x:%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
}

static int is_bcast(const uint8_t *m) {
	for (int i = 0; i < 6; i++) if (m[i] != 0xff) return 0;
	return 1;
}

static int is_station(const uint8_t *m) {
	for (int i = 0; i < nsta; i++) if (!memcmp(stations[i], m, 6)) return 1;
	return 0;
}

static int parse_mac(const char *s, uint8_t *out) {
	unsigned v[6];
	if (strlen(s) != 17) return -1;
	if (sscanf(s, "%2x:%2x:%2x:%2x:%2x:%2x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]) != 6) return -1;
	for (int i = 0; i < 6; i++) out[i] = (uint8_t)v[i];
	return 0;
}

static int freq_to_ch(int f) {
	if (f == 2484) return 14;
	if (f >= 2412 && f <= 2472) return (f - 2407) / 5;
	if (f >= 5000 && f <= 5895) return (f - 5000) / 5;
	return 0;
}

/* Radiotap: Frequenz, Signal (dBm), Flags. → Länge des Kopfes oder -1 */
static int radiotap(const uint8_t *p, size_t len, int *freq, int *rssi, int *flags) {
	if (len < 8 || p[0] != 0) return -1;
	size_t hlen = le16(p + 2);
	if (hlen < 8 || hlen > len) return -1;
	uint32_t present = le32(p + 4);
	size_t off = 8;
	uint32_t w = present;
	while (w & 0x80000000u) {           /* weitere present-Wörter überspringen */
		if (off + 4 > hlen) return -1;
		w = le32(p + off);
		off += 4;
	}
	*freq = 0; *rssi = 0; *flags = 0;
	static const struct { uint8_t align, size; } f[6] = { {8, 8}, {1, 1}, {1, 1}, {2, 4}, {1, 2}, {1, 1} };
	for (int bit = 0; bit < 6; bit++) {
		if (!(present & (1u << bit))) continue;
		off = (off + f[bit].align - 1) & ~(size_t)(f[bit].align - 1);
		if (off + f[bit].size > hlen) return (int)hlen;
		if (bit == 1) *flags = p[off];
		else if (bit == 3) *freq = le16(p + off);
		else if (bit == 5) *rssi = (int8_t)p[off];
		off += f[bit].size;
	}
	return (int)hlen;
}

static void add_beacon(const uint8_t *bssid, int freq, int ch, int rssi, const uint8_t *ssid, int slen) {
	int i;
	for (i = 0; i < nb; i++) if (!memcmp(btab[i].bssid, bssid, 6)) break;
	if (i == nb) {
		if (nb >= MAX_B) return;
		memset(&btab[nb], 0, sizeof btab[nb]);
		memcpy(btab[nb].bssid, bssid, 6);
		nb++;
	}
	struct bent *e = &btab[i];
	e->n++;
	e->freq = freq;
	if (ch) e->ch = ch;
	if (rssi) { e->rsum += rssi; e->rn++; }
	if (slen >= 0 && slen <= 32) { memcpy(e->ssid, ssid, (size_t)slen); e->slen = slen; }
}

static void add_deauth(const uint8_t *bssid, int sub, int bcast, int rssi, int reason) {
	int i;
	for (i = 0; i < nd; i++) if (dtab[i].sub == sub && !memcmp(dtab[i].bssid, bssid, 6)) break;
	if (i == nd) {
		if (nd >= MAX_D) return;
		memset(&dtab[nd], 0, sizeof dtab[nd]);
		memcpy(dtab[nd].bssid, bssid, 6);
		dtab[nd].sub = sub;
		nd++;
	}
	struct dent *e = &dtab[i];
	e->n++;
	if (bcast) e->bcast++;
	if (rssi) { e->rsum += rssi; e->rn++; }
	e->reason = reason;
}

static void add_station(const uint8_t *bssid, const uint8_t *sta, int freq, int rssi) {
	for (int i = 0; i < ns; i++) if (!memcmp(stab[i].bssid, bssid, 6) && !memcmp(stab[i].sta, sta, 6)) return;
	if (ns >= MAX_S) return;
	memcpy(stab[ns].bssid, bssid, 6);
	memcpy(stab[ns].sta, sta, 6);
	stab[ns].freq = freq;
	stab[ns].rssi = rssi;
	ns++;
}

/* Beacon-Elemente: SSID (0), DS-Parameter (3), HT-Operation (61) */
static void beacon(const uint8_t *bssid, const uint8_t *body, size_t blen, int freq, int rssi) {
	const uint8_t *ssid = NULL;
	int slen = -1, ch = 0, htch = 0;
	size_t off = 12;                     /* Zeitstempel, Intervall, Fähigkeiten */
	while (off + 2 <= blen) {
		uint8_t id = body[off], l = body[off + 1];
		if (off + 2 + l > blen) break;
		const uint8_t *v = body + off + 2;
		if (id == 0 && slen < 0 && l <= 32) { ssid = v; slen = l; }
		else if (id == 3 && l >= 1) ch = v[0];
		else if (id == 61 && l >= 1) htch = v[0];
		off += 2 + (size_t)l;
	}
	if (!ch) ch = htch;
	if (!ch) ch = freq_to_ch(freq);
	add_beacon(bssid, freq, ch, rssi, ssid, slen);
}

static void frame(const uint8_t *p, size_t len) {
	int freq, rssi, flags;
	int hl = radiotap(p, len, &freq, &rssi, &flags);
	if (hl < 0) return;
	frames++;
	if (flags & 0x40) return;            /* Prüfsumme falsch */
	const uint8_t *h = p + hl;
	size_t n = len - (size_t)hl;
	if ((flags & 0x10) && n >= 4) n -= 4; /* FCS am Ende */
	if (n < 24) return;
	uint16_t fc = le16(h);
	if (fc & 3) return;                  /* Protokollversion */
	int type = (fc >> 2) & 3, sub = (fc >> 4) & 0xf;
	const uint8_t *a1 = h + 4, *a2 = h + 10, *a3 = h + 16;
	if (type == 0) {
		if (sub == 8) beacon(a3, h + 24, n - 24, freq, rssi);
		else if (sub == 12 || sub == 10) add_deauth(a3, sub, is_bcast(a1), rssi, n >= 26 ? le16(h + 24) : 0);
	} else if (type == 2 && nsta) {
		int ds = (fc >> 8) & 3;
		if (ds == 1 && is_station(a2)) add_station(a1, a2, freq, rssi);       /* Gerät → AP */
		else if (ds == 2 && is_station(a1)) add_station(a2, a1, freq, rssi);  /* AP → Gerät */
	}
}

static void flush(long sec) {
	for (int i = 0; i < nb; i++) {
		struct bent *e = &btab[i];
		printf("B ");
		pmac(e->bssid);
		printf(" %d %d %d %ld ", e->freq, e->ch, e->n, e->rn ? e->rsum / e->rn : 0L);
		if (e->slen > 0) for (int k = 0; k < e->slen; k++) printf("%02x", e->ssid[k]);
		else printf("-");
		printf("\n");
	}
	for (int i = 0; i < nd; i++) {
		struct dent *e = &dtab[i];
		printf("D ");
		pmac(e->bssid);
		printf(" %d %d %d %ld %d\n", e->sub, e->n, e->bcast, e->rn ? e->rsum / e->rn : 0L, e->reason);
	}
	for (int i = 0; i < ns; i++) {
		printf("S ");
		pmac(stab[i].bssid);
		printf(" ");
		pmac(stab[i].sta);
		printf(" %d %d\n", stab[i].freq, stab[i].rssi);
	}
	printf("T %ld %lu\n", sec, frames);
	fflush(stdout);
	nb = nd = ns = 0;
	frames = 0;
}

static int run_pcap(const char *file) {
	FILE *f = fopen(file, "rb");
	if (!f) { printf("E open %d\n", errno); return 2; }
	uint8_t gh[24];
	if (fread(gh, 1, 24, f) != 24) { fclose(f); printf("E pcap 0\n"); return 2; }
	uint32_t magic = le32(gh);
	if (magic != 0xa1b2c3d4u && magic != 0xa1b23c4du) { fclose(f); printf("E pcap 1\n"); return 2; }
	if (le32(gh + 20) != 127) { fclose(f); printf("E linktype %u\n", le32(gh + 20)); return 2; }
	static uint8_t buf[65536];
	long cur = -1;
	uint8_t rh[16];
	while (fread(rh, 1, 16, f) == 16) {
		long sec = (long)le32(rh);
		uint32_t incl = le32(rh + 8);
		if (incl > sizeof buf) break;
		if (fread(buf, 1, incl, f) != incl) break;
		if (cur >= 0 && sec != cur) flush(cur);
		cur = sec;
		frame(buf, incl);
	}
	fclose(f);
	if (cur >= 0) flush(cur);
	return 0;
}

static int run_live(const char *ifname) {
	unsigned idx = if_nametoindex(ifname);
	if (!idx) { printf("E ifindex %d\n", errno); fflush(stdout); return 3; }
	int fd = socket(AF_PACKET, SOCK_RAW, htons(ETH_P_ALL));
	if (fd < 0) { printf("E socket %d\n", errno); fflush(stdout); return 2; }
	struct sockaddr_ll sll;
	memset(&sll, 0, sizeof sll);
	sll.sll_family = AF_PACKET;
	sll.sll_protocol = htons(ETH_P_ALL);
	sll.sll_ifindex = (int)idx;
	if (bind(fd, (struct sockaddr *)&sll, sizeof sll) < 0) { printf("E bind %d\n", errno); fflush(stdout); close(fd); return 3; }
	static uint8_t buf[BUF];
	struct timespec ts;
	clock_gettime(CLOCK_REALTIME, &ts);
	long cur = ts.tv_sec;
	while (!stop) {
		struct pollfd pfd = { .fd = fd, .events = POLLIN };
		int r = poll(&pfd, 1, 200);
		clock_gettime(CLOCK_REALTIME, &ts);
		if (ts.tv_sec != cur) { flush(cur); cur = ts.tv_sec; }
		if (r < 0) { if (errno == EINTR) continue; printf("E poll %d\n", errno); fflush(stdout); close(fd); return 2; }
		if (r == 0) continue;
		if (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) { printf("E recv %d\n", ENODEV); fflush(stdout); close(fd); return 3; }
		for (int k = 0; k < 64; k++) {
			struct sockaddr_ll from;
			socklen_t fl = sizeof from;
			ssize_t n = recvfrom(fd, buf, sizeof buf, MSG_DONTWAIT, (struct sockaddr *)&from, &fl);
			if (n < 0) {
				if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) break;
				printf("E recv %d\n", errno); fflush(stdout); close(fd); return 3;
			}
			if (from.sll_hatype != ARPHRD_IEEE80211_RADIOTAP) continue;   /* noch nicht im Monitor-Modus */
			frame(buf, (size_t)n);
		}
	}
	close(fd);
	return 0;
}

int main(int argc, char **argv) {
	const char *iface = NULL, *file = NULL, *sta = NULL;
	int opt;
	while ((opt = getopt(argc, argv, "i:r:s:")) != -1) {
		if (opt == 'i') iface = optarg;
		else if (opt == 'r') file = optarg;
		else if (opt == 's') sta = optarg;
		else { fprintf(stderr, "Aufruf: gc-wlanwache -i <iface>|-r <pcap> [-s mac,…]\n"); return 1; }
	}
	if (!iface == !file) { fprintf(stderr, "Aufruf: gc-wlanwache -i <iface>|-r <pcap> [-s mac,…]\n"); return 1; }
	if (iface && (strlen(iface) == 0 || strlen(iface) >= IF_NAMESIZE)) { fprintf(stderr, "Schnittstelle ungültig\n"); return 1; }
	if (sta) {
		char tmp[MAX_STA * 18 + 1];
		if (strlen(sta) >= sizeof tmp) { fprintf(stderr, "zu viele Geräte\n"); return 1; }
		strcpy(tmp, sta);
		for (char *save = NULL, *t = strtok_r(tmp, ",", &save); t && nsta < MAX_STA; t = strtok_r(NULL, ",", &save)) {
			if (parse_mac(t, stations[nsta]) == 0) nsta++;
		}
	}
	struct sigaction sa;
	memset(&sa, 0, sizeof sa);
	sa.sa_handler = on_signal;
	sigaction(SIGTERM, &sa, NULL);
	sigaction(SIGINT, &sa, NULL);
	signal(SIGPIPE, SIG_IGN);
	return file ? run_pcap(file) : run_live(iface);
}
