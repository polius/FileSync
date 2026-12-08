<div align="center">
<img src="web/assets/icon.png" alt="FileSync Logo" width="80">
<h1 align="center">FileSync</h1>

**Send files from one device to many, in real time: private, peer-to-peer, with no size limit.**

<p align="center">
<a href="https://github.com/polius/filesync/actions/workflows/release.yml"><img src="https://github.com/polius/filesync/actions/workflows/release.yml/badge.svg"></a>&nbsp;<a href="https://github.com/polius/filesync/releases"><img alt="GitHub Release" src="https://img.shields.io/github/v/release/polius/filesync"></a>&nbsp;<a href="https://hub.docker.com/r/poliuscorp/filesync"><img alt="Docker Pulls" src="https://img.shields.io/docker/pulls/poliuscorp/filesync"></a>&nbsp;<a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue.svg"></a>
</p>

<br>

![FileSync](web/assets/filesync.png)

</div>

## Features

- **Private**: files and messages go straight between browsers. Secure links are encrypted end-to-end with post-quantum hybrid encryption; the server never sees them.
- **Post-quantum**: every file, file name and room message is sealed with AES-256-GCM under keys from a hybrid X-Wing (X25519 + ML-KEM-768) handshake. There is no classical-only fallback.
- **Verified links**: a 256-bit key in the link, never sent to the server, authenticates the room. Links without the key show a neutral **Room ID only** status. This is normal when you open your own room ID on another device, or a trusted colleague shares it; the modal explains that the host isn’t confirmed.
- **Any file size**: files stream to disk as they arrive, so memory stays low.
- **Checked on arrival**: every file is verified with SHA-256 when it lands.
- **Automatic resume**: interrupted transfers continue from the last byte saved.
- **One-to-many**: share a link or QR code; everyone can send, receive and download all as a zip.
- **Folders, paste and messages**: send folders, paste from the clipboard, chat with the room.
- **Works across networks**: direct connection when possible, automatic relay when not.
- **No installs or accounts**: recipients just open a link. Rooms can have a password.
- **Self-hosted**: one Docker image plus a TURN relay, started with one command.

## How it works

<p align="center">
  <a href="https://pol.alzina.dev/videos/filesync.mp4">
    <img src="web/assets/video-poster.png"
      alt="Watch the FileSync video — a one-minute walkthrough of how it works">
  </a>
</p>

<p align="center"><em>One minute: opening a room, sharing the link, sending files browser to browser,
verified links, and resuming large transfers. Plays as an MP4 in your browser.</em></p>

## Security

FileSync encrypts file contents, file metadata, and room messages end-to-end with AES-256-GCM. Secure links derive keys from a hybrid X-Wing (X25519 + ML-KEM-768) handshake authenticated by the 256-bit room key in the URL fragment. The fragment is never sent to the signaling server. A peer or client that does not support the v2 protocol is refused; there is no plaintext fallback.

A link without the key shows as **Room ID only** in the UI. That session is still PQ-encrypted, but it is **unauthenticated**: a malicious signaling server could sit in the middle, so FileSync marks it **Room ID only** (unverified) and does not include it in the end-to-end claim. Secure links are never silently downgraded to unverified links.

The signaling server still sees connection metadata (IP addresses, SDP, ICE candidates, room id, and timing). Anyone with the full link is in the room, and the host can read room messages. The optional room password is an access check, not a key-derivation factor. See [SECURITY.md](SECURITY.md) for the exact claim and limits.

## Self-hosting

### Prerequisites

- [Docker](https://docs.docker.com/get-docker/) with [Docker Compose](https://docs.docker.com/compose/install/)
- The TURN server (coturn) uses host networking. That works out of the box on Linux; on Docker Desktop (macOS, Windows), turn on [host networking](https://docs.docker.com/engine/network/drivers/host/#docker-desktop) in Settings first

### Option A — HTTP (quick local test)

For trying FileSync on your own network. Over plain HTTP, received files are held in memory until complete, so for large files use [Option B](#option-b--https-own-domain-recommended).

```bash
mkdir filesync && cd filesync
curl -fsSLO https://raw.githubusercontent.com/polius/filesync/main/deploy/docker-compose.yml
docker compose up -d
```

Open `http://localhost` on this machine, or `http://<this machine's IP>` from another device on the same network.

### Option B — HTTPS (own domain, recommended)

You need a server with a public IP and a domain name.

1. Point your domain's DNS (an `A` record) at the server.
2. Open the [required ports](#required-ports) on the server's firewall.
3. Download the two files:

   ```bash
   mkdir filesync && cd filesync
   curl -fsSLO https://raw.githubusercontent.com/polius/filesync/main/deploy/docker-compose-ssl.yml
   curl -fsSLO https://raw.githubusercontent.com/polius/filesync/main/deploy/Caddyfile
   ```

4. Open `Caddyfile` and replace `yourdomain.com` on the first line with your domain.
5. Start it:

   ```bash
   docker compose -f docker-compose-ssl.yml up -d
   ```

Open `https://yourdomain.com`. Caddy gets the certificate automatically.

### Updating

From the `filesync` folder:

```bash
docker compose pull && docker compose up -d
```

For Option B, add `-f docker-compose-ssl.yml` after `docker compose` in both commands. When the release notes say the compose files changed, download them again first.

### Required ports

Open these on your server's firewall (and in your cloud provider's security group, if it has one):

| Port | Protocol | Purpose |
|---|---|---|
| `80` and `443` | TCP | Web interface (`80` only redirects to HTTPS in Option B) |
| `3478` | TCP + UDP | STUN/TURN: finding the best connection between devices |
| `50000–50100` | UDP | TURN relay range, used when a direct connection isn't possible |

Most transfers connect directly. The relay range carries traffic only when one side is behind a strict firewall or symmetric NAT. Each pair of devices uses at most one relay port, so the default range serves about 100 relayed pairs at once.

If something doesn't work on a device, open `/test.html` on it for a diagnostic report.

### Configuration (optional)

Set these as `environment:` entries on the `filesync` service.

| Variable | Default | Purpose |
|---|---|---|
| `TURN_HOST` | the address users open | Hostname or IP of the TURN server, if it differs from the website's |
| `TURN_PORT` | `3478` | TURN/STUN port advertised to browsers |
| `TURN_EXTERNAL_IP` | unset | Public IP of the TURN server. Set it when the website sits behind a CDN or proxy whose address isn't the TURN server's |
| `FILESYNC_TURN_TTL_SECONDS` | `3600` | Lifetime of TURN credentials (browsers refresh them automatically) |
| `FILESYNC_CLAIM_GRACE_SECONDS` | `120` | How long a room stays reserved after its host disconnects, so a reload keeps the same link |
| `FILESYNC_MAX_WS` | `10000` | Maximum simultaneous signaling connections |
| `FILESYNC_EXPOSE_STATS` | unset | Set to `1` to include connection counts in `/api/health` |

**Custom HTTP port.** In `docker-compose.yml`, change the first number of the `filesync` port mapping, for example `"8080:80"`.

## Related projects

If you prefer the terminal, check out [fsend](https://github.com/polius/fsend): fast, private file sharing from your command line.

## License

Released under the [MIT License](LICENSE). Third-party components and their licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

<br>

![File Transfer - https://xkcd.com/949](web/assets/comic.png)

*Comic: [xkcd #949 — "File Transfer"](https://xkcd.com/949) by [Randall Munroe](https://xkcd.com), licensed under [CC BY-NC 2.5](https://creativecommons.org/licenses/by-nc/2.5/).*
