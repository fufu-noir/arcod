# Arcod Desktop (Flutter)

Native-feeling desktop client for Arcod: search Qobuz / Tidal (beta), download straight to disk with
your own folder layout, FLAC/MP3 tagging, cover art and lyrics. Windows first; the code has no
Windows-only dependencies, so macOS/Linux builds are a matter of running the Flutter build there.

## How it talks to Arcod
* Everything goes through `https://api.arcod.xyz/v2/desktop/*` with the user's Supabase JWT.
  The server must have the desktop API enabled (`DESKTOP_API_ENABLED=true` or
  `POST /admin/desktop-policy`) — it is closed by default.
* Audio bytes are fetched from the URL the server returns (Arcod's relay / egress), never from the
  Qobuz CDN directly. Tidal files are prepared by the server (`/tidal/download`).
* Each download is reported to `/v2/desktop/downloads/local` (admission control + history), same
  protocol as the website's local mode.
* The client sends `X-Arcod-Client: desktop/<version>`; the server can refuse old versions.

## Develop
```bash
flutter pub get
flutter test                      # naming, tagging (needs ffmpeg/ffprobe/metaflac), engine, UI screenshots
dart run tool/dev_stub.dart       # fake backend on 127.0.0.1:8799 (needs ffmpeg)
flutter run -d windows --dart-define=ARCOD_API_BASE=http://127.0.0.1:8799 --dart-define=ARCOD_DEV_FAKE_AUTH=true
python3 tool/gen_palettes.py      # regenerate theme palettes from ../app/globals.css
```
`ARCOD_DEV_FAKE_AUTH` skips Supabase and the window manager; it is off in normal builds.

## Build (Windows)
`flutter build windows --release` in a normal terminal. Over SSH see `tool/windows_build.cmd`.
Output: `build/windows/x64/runner/Release/` — ship the whole folder (zip it).

## Not included yet
Google sign-in (needs a redirect URL allow-listed in Supabase), auto-update, installer/signing,
Tidal playlists, persistent queue across restarts (partial `.part` files do resume when you re-queue).
