# Running Stremio's server for remux

Multitap can copy a film's video instead of transcoding it ("remux") through
Stremio's streaming server, as a second engine beside the one that transcodes,
such as Rivulet Engine. This guide sets that server up so that only Multitap can
reach it, and so that it can reach as little as possible itself.

It is optional. Without it everything is transcoded.

**Contents:** [Before you start](#before-you-start) ·
[Ports](#ports-give-it-its-own) · [A: Docker](#a-docker) ·
[B: Linux, without Docker](#b-linux-without-docker) · [C: Windows](#c-windows) ·
[Add it to Multitap](#add-it-to-multitap) · [Check it](#check-it) ·
[Updates](#updates) · [When it doesn't remux](#when-it-doesnt-remux) ·
[Remove it](#remove-it)

## Before you start

What you are about to run:

- **It is closed source.** Stremio publishes it; Multitap neither ships nor
  changes it. Adding it means trusting it with your sources, debrid links
  included.
- **Version 4.25.0 or later.** Multitap refuses older ones, which leave gaps in
  some HEVC films.

What it does that you have to contain:

| It | So |
|---|---|
| has no password | nothing but Multitap may reach its port |
| listens on every address of the machine | bind it to loopback, or close its port with a firewall |
| fetches any address it is given | keep it off your home network where you can. Multitap refuses sources on private addresses, but can't see where a redirect leads |
| prints every source URL, debrid keys included | throw its console output away |
| ends a session without an error when one too many starts | raise its limit before Multitap's |

What was tested: version 4.25.0 with Node 26, on Windows 11 (ffmpeg 9.1) and
Ubuntu (ffmpeg 8.0), with the `listen.cjs` below. `start.cmd` was run
as it stands here. Stremio's Docker image, the firewall rules, the systemd service
and the scheduled task were not: they were only checked for mistakes in form. Each
way ends with a check that shows whether they do their job, so don't skip it.

## Ports: give it its own

The server has no setting for its port. It asks for 11470, which Rivulet Engine
uses too, and tries up to 11474 when that one is taken.

**On Windows that goes wrong without a word.** With Rivulet on `127.0.0.1:11470`,
Stremio's server also gets 11470, for the machine's other addresses. Requests it
makes to itself, for torrents and for sources that need headers, then end up at
Rivulet.

In Docker each container has its own ports, so there is nothing to do. Elsewhere,
save this as `listen.cjs` next to `server.js`. It is loaded first and decides
where the server listens; `server.js` stays as it is.

```js
// Where Stremio's server listens: STREMIO_HOST (default 127.0.0.1) and
// STREMIO_PORT (default 11480). Everything else it opens is on loopback only.
const net = require('node:net');
const { listen } = net.Server.prototype;
const HOST = process.env.STREMIO_HOST || '127.0.0.1';
const PORT = Number(process.env.STREMIO_PORT || 11480);
net.Server.prototype.listen = function (...args) {
  const options = typeof args[0] === 'object' && args[0] !== null ? args[0] : { port: args[0] };
  if (options.path !== undefined || options.fd !== undefined) return listen.apply(this, args);
  const wanted = Number(options.port || 0);
  const own = wanted >= 11470 && wanted <= 11474;
  const done = args.filter((arg) => typeof arg === 'function');
  return listen.call(
    this,
    { ...options, port: own ? PORT : wanted, host: own ? HOST : '127.0.0.1' },
    ...done,
  );
};
```

Torrents still work, over connections the server opens itself.

**Multitap on the same machine:** leave `STREMIO_HOST` alone.
**Multitap on another machine:** set `STREMIO_HOST=0.0.0.0` and let only
Multitap's address through the firewall. Binding the LAN address alone isn't
enough: the server also has to reach itself on `127.0.0.1`.

## A: Docker

The safest way when Multitap runs in Docker too: the server gets no published
port, so only containers on its network can reach it.

```yaml
# compose.yaml: add the service and the network, and the network to Multitap.
services:
  multitap:
    # …as you have it…
    networks: [default, remux]

  stremio:
    image: stremio/server:v4.25.0
    restart: unless-stopped
    # No `ports:`. Don't add any.
    networks: [remux]
    # A public resolver: the firewall below closes the way to one at home.
    dns: [9.9.9.9, 1.1.1.1]
    environment:
      NO_HTTPS_SERVER: '1'
      CASTING_DISABLED: '1'
    volumes:
      - stremio:/root/.stremio-server
    cap_drop: [ALL]
    security_opt: ['no-new-privileges:true']
    # It prints source URLs: keep none of it.
    logging:
      driver: none

networks:
  remux:
    ipam:
      config:
        - subnet: 172.30.50.0/24

volumes:
  stremio:
```

If Multitap had no `networks:` before, it was on `default`: keep that in the list,
or it loses its other connections.

**Keep it off your home network.** A container can still open connections to your
LAN and to the host. On a Linux host, as root, in this order (each rule goes on
top of the one before):

```bash
for net in 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
  iptables -I DOCKER-USER -s 172.30.50.0/24 -d "$net" -j DROP
done
iptables -I DOCKER-USER -s 172.30.50.0/24 -d 172.30.50.0/24 -j RETURN
iptables -I INPUT -s 172.30.50.0/24 -j DROP
```

Every container on that network is held to this, Multitap's connections over its
other networks are not. The rules are gone after a restart of the host: add them
to whatever sets up your firewall.

Check both halves. The first must fail, the second must print `{"success":true}`:

```bash
docker compose exec stremio wget -T 5 -t 1 -qO- http://192.168.1.1/   # your router
docker compose exec stremio wget -qO- http://127.0.0.1:11470/heartbeat
```

Multitap's address for it is `http://stremio:11470`.

## B: Linux, without Docker

You need Node (26 was tested) and ffmpeg with ffprobe.

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin stremio
sudo mkdir -p /opt/stremio
sudo curl -fo /opt/stremio/server.js https://dl.strem.io/server/v4.25.0/desktop/server.js
sha256sum /opt/stremio/server.js
# b0d405e5d46811fb6624a4a612c40b66d9fb276480d076a53cc5f72035891a05 is the file tested
```

Put `listen.cjs` in `/opt/stremio` too, and this in
`/etc/systemd/system/stremio.service`:

```ini
[Unit]
Description=Stremio's server, for remux
After=network-online.target
Wants=network-online.target

[Service]
User=stremio
WorkingDirectory=/opt/stremio
ExecStart=/usr/bin/node -r ./listen.cjs server.js
Environment=APP_PATH=/var/lib/stremio NO_HTTPS_SERVER=1 CASTING_DISABLED=1
Environment=FFMPEG_BIN=/usr/bin/ffmpeg FFPROBE_BIN=/usr/bin/ffprobe
# Multitap on another machine: uncomment, and add its address to IPAddressAllow.
#Environment=STREMIO_HOST=0.0.0.0
Restart=on-failure
# It prints source URLs: keep none of it.
StandardOutput=null
StandardError=null

# No way to or from the home network, for it and the ffmpeg it starts.
IPAddressAllow=localhost
IPAddressDeny=10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 fc00::/7 fe80::/10

StateDirectory=stremio
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
NoNewPrivileges=true
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
```

- If `/etc/resolv.conf` names a resolver on your LAN rather than `127.0.0.53`, add
  that address to `IPAddressAllow`, or no source will open.
- Node from a version manager isn't in `/usr/bin`: put its full path in
  `ExecStart`. Under `/home` it is hidden by `ProtectHome`.

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now stremio
curl http://127.0.0.1:11480/heartbeat        # {"success":true}
```

Then from another machine, `curl -m 5 http://<this machine>:11480/heartbeat` must
fail. With Multitap elsewhere, it must fail from everywhere but there.

Multitap's address for it is `http://127.0.0.1:11480`, or the machine's address.

## C: Windows

You need Node (26 was tested) and ffmpeg with ffprobe. In PowerShell as
administrator, with your own paths:

```powershell
$dir = 'C:\stremio'
New-Item -ItemType Directory -Force $dir, "$dir\data" | Out-Null
Copy-Item (Get-Command node).Source "$dir\node.exe"
Invoke-WebRequest https://dl.strem.io/server/v4.25.0/desktop/server.js -OutFile "$dir\server.js"
(Get-FileHash "$dir\server.js").Hash
# B0D405E5D46811FB6624A4A612C40B66D9FB276480D076A53CC5F72035891A05 is the file tested
```

It gets its own copy of `node.exe`, so that firewall rules for it touch nothing
else. Put `listen.cjs` in the folder too, and this as `start.cmd`, with the paths
of your ffmpeg. It names that copy in full: a plain `node.exe` can be another one.

```bat
@echo off
cd /d "%~dp0"
set APP_PATH=%~dp0data
set LOCALAPPDATA=%~dp0data
set NO_HTTPS_SERVER=1
set CASTING_DISABLED=1
set FFMPEG_BIN=C:\ffmpeg\bin\ffmpeg.exe
set FFPROBE_BIN=C:\ffmpeg\bin\ffprobe.exe
rem Multitap on another machine: remove the "rem" from the next line.
rem set STREMIO_HOST=0.0.0.0
"%~dp0node.exe" -r ./listen.cjs server.js >nul 2>&1
```

**The firewall, before the first start.** Only if Multitap is on another machine,
let it in (here it is `192.168.1.20`):

```powershell
New-NetFirewallRule -DisplayName 'Stremio for Multitap' -Direction Inbound -Action Allow `
  -Program 'C:\stremio\node.exe' -Protocol TCP -LocalPort 11480 -RemoteAddress 192.168.1.20
```

If Windows asks whether to allow `node.exe` all the same, your answer becomes a
rule too, which opens the port to everyone or closes it to Multitap. Delete that
rule under "Inbound Rules".

And keep it from opening connections to the home network:

```powershell
New-NetFirewallRule -DisplayName 'Stremio: no LAN' -Direction Outbound -Action Block `
  -Program 'C:\stremio\node.exe' `
  -RemoteAddress 10.0.0.0/8, 100.64.0.0/10, 169.254.0.0/16, 172.16.0.0/12, 192.168.0.0/16
```

ffmpeg fetches sources as well. For the same protection there, give the server its
own copies of `ffmpeg.exe` and `ffprobe.exe`, and make the same rule for each. Names
still resolve when your router does that: Windows asks it from a service of its
own.

**Start it with the machine,** under an account with few rights:

```powershell
icacls C:\stremio\data /grant '*S-1-5-19:(OI)(CI)M'
Register-ScheduledTask -TaskName 'Stremio for Multitap' `
  -Action (New-ScheduledTaskAction -Execute 'C:\stremio\start.cmd') `
  -Trigger (New-ScheduledTaskTrigger -AtStartup) `
  -Principal (New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount) `
  -Settings (New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1))
Start-ScheduledTask 'Stremio for Multitap'
Invoke-RestMethod http://127.0.0.1:11480/heartbeat      # success: True
```

(`S-1-5-19` is the "Local Service" account.) From a machine that isn't Multitap's,
`http://<this machine>:11480/heartbeat` must not answer.

Multitap's address for it is `http://127.0.0.1:11480`, or the machine's address.

## Add it to Multitap

**First its own limits.** It keeps one session at once and drops the other when a
second starts, and a session works on one audio and one subtitle track at a time.
To allow two sessions, and people in one session to choose different languages,
tell it so; it remembers:

```bash
curl -X POST http://127.0.0.1:11480/settings -H 'Content-Type: application/json' \
  -d '{"transcodeConcurrency":2,"transcodeTrackConcurrency":4}'
# in Docker:
docker compose exec stremio wget -qO- --header 'Content-Type: application/json' \
  --post-data '{"transcodeConcurrency":2,"transcodeTrackConcurrency":4}' http://127.0.0.1:11470/settings
```

A remux costs little: two small ffmpeg processes, one of them encoding sound. Your
upload speed is the limit to think about, as films go out at their full bitrate.

**Then the engine,** with the same number as `liveConcurrency`:

```bash
curl -X PUT localhost:8080/v1/admin/engines/copier -H "Authorization: Bearer $ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{
    "name": "Copier", "kind": "stremio", "transport": "lan", "address": "http://127.0.0.1:11480",
    "capabilities": { "hwaccel": "none", "liveMaxHeight": 2160, "preparedMaxHeight": 2160,
      "tonemap": false, "sessionOverrides": false, "liveConcurrency": 2, "prepareConcurrency": 0 }
  }'
```

- **The port has to be the one the server itself listens on.** Multitap hands it
  URLs of its own (`127.0.0.1` and that port), so a port mapped to another number
  breaks torrents and sources that need headers.
- `liveMaxHeight` is the tallest film it may copy.
- Your other engine stays the default: this one is never chosen for a transcode.

## Check it

`GET /v1/admin/engines/copier` says `"online": true` within a minute. Then create a
session that insists on a remux, for an H.264 film in an MKV or MP4 file:

```bash
curl -X POST localhost:8080/v1/sessions -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"item":{"type":"movie","id":"tt1254207"},"source":{"key":"<a key from the source list>"},"delivery":"remux"}'
```

`GET /v1/sessions/{id}` ends in `"status": "ready"` with `"delivery": "remux"` and
`"engineId": "copier"`.

Clients get a remux by themselves once they send `player`, what they can play, with
a session. For a session several people watch, send what
all their players can play. They share one of the engine's sessions, so
`liveConcurrency` is how many films can be watched at once. Multitap keeps up to
256 MiB of each in memory for that (`MULTITAP_REMUX_CACHE_BYTES`).

## Updates

It doesn't update itself. Stay on a version until you want another, then change the
image tag or `server.js`, restart it, and repeat [Check it](#check-it). Multitap
compares what the server makes with what it expects, so a version that behaves
otherwise gives transcodes or `delivery-unavailable`, not broken films.

## When it doesn't remux

| You see | Meaning |
|---|---|
| The engine is offline | Wrong address or port, or a firewall rule too many. Try `/heartbeat` from Multitap's machine (or container) |
| `delivery-unavailable` | The film can't be copied, the player doesn't take it, or the server is too old. Multitap's log says which (`source cannot be copied`, `the player or the request rules out a remux`, `too old to remux`). MPEG-TS files and films with badly placed keyframes are ordinary cases |
| `engine-busy` | As many sessions as it may have. One that is paused counts for four minutes |
| "`transcodeConcurrency` setting is lower" in the log | Raise it on the server, or lower `liveConcurrency` |
| "`transcodeTrackConcurrency` setting is 1" in the log | People in one session who choose different audio or subtitles slow each other down. Raise it on the server |
| Plain links work; torrents, or sources with headers, don't | The port in the address isn't the one the server listens on, or it shares 11470 with the other engine ([Ports](#ports-give-it-its-own)) |
| `probe-failed` for everything | It can't resolve names or reach the internet: the DNS notes in A and B |
| `auto` always transcodes | The client sends no `player`, or the film's name already rules a remux out |

## Remove it

`DELETE /v1/admin/engines/copier`, then stop the service and delete its folder or
volume. Sessions are transcoded again; nothing else changes.
