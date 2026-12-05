# FFmpeg.wasm UMD loader

`ffmpeg.js` and `814.ffmpeg.js` are the unmodified UMD build of
[`@ffmpeg/ffmpeg@0.12.15`](https://www.npmjs.com/package/@ffmpeg/ffmpeg) (MIT).
They are served from our origin so the loader is not a third-party script.

The wasm core remains pinned to `@ffmpeg/core@0.12.10` on jsdelivr (already allowed by
the production CSP `connect-src` and `script-src`):

- `https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js`
- `https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm`

Do not switch back to `@ffmpeg/core@0.8.5`: it reserves a 2 GiB shared heap at startup,
which fails on some browsers with
`RangeError: WebAssembly.Memory(): could not allocate memory`.
