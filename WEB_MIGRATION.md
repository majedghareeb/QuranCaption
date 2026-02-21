# Web Migration Notes

This repository is a Tauri desktop app first. The current Docker setup runs a web-compatible subset.

## What was added

- `Dockerfile` (Svelte static build + Nginx runtime)
- `docker-compose.yml` (runs web app on `http://localhost:4173`)
- `docker/nginx.conf` (SPA routing fallback)
- runtime platform guard: `src/lib/platform/runtime.ts`
- command bridge: `src/lib/platform/bridge.ts` (routes Tauri `invoke` to `/api/*` in web mode)
- backend scaffold service: `backend/server.mjs` + `backend/Dockerfile`
- backend functional endpoints now implemented:
  - `/api/media/duration`
  - `/api/media/video-dimensions`
  - `/api/media/waveform`
  - `/api/media/cut-audio`
  - `/api/media/cut-video`
  - `/api/media/concat-audio`
  - `/api/media/convert-audio-cbr`
  - `/api/files/save-text`
  - `/api/files/save-binary`
  - `/api/files/download`
  - `/api/files/delete`
  - `/api/downloads/youtube`
  - `/api/segmentation/check-local`
  - `/api/segmentation/install-local` (returns structured unavailable response in web mode)
  - `/api/segmentation/local-legacy` (structured unavailable response)
  - `/api/segmentation/local-multi` (structured unavailable response)
  - `/api/segmentation/cloud` (passthrough when `SEGMENTATION_API_URL` is configured)
  - `/api/export/video` (basic ffmpeg image-sequence render + optional first-audio mux)
  - `/api/export/concat-videos`
  - `/api/export/cancel`
  - `/api/export/progress` (polling endpoint for in-flight export progress)

## Web-safe fallbacks added

- Settings persistence: localStorage fallback (`src/lib/classes/Settings.svelte.ts`)
- Project persistence: localStorage fallback (`src/lib/services/ProjectService.ts`)
- Export list persistence: localStorage fallback (`src/lib/services/ExportService.ts`)
- File export for text outputs: browser download fallback (`src/lib/services/ExportFileService.ts`)
- Discord RPC: disabled on web (`src/lib/services/DiscordService.ts`)
- Window controls/fullscreen: browser-safe behavior (`src/lib/components/TitleBar.svelte`, `src/lib/classes/ProjectEditorState.svelte.ts`)
- API bridge wiring for core operations (`Asset`, `WaveformService`, `AutoSegmentation`, download/trimming flows)

## Still desktop-only (not fully migrated)

- Media processing via Rust commands (`ffmpeg/ffprobe`, cut/concat, dimensions, waveform)
- Video export pipeline (hidden Tauri window + Rust exporter)
- Local AI segmentation installer/runtime
- Native file/folder dialogs and filesystem path workflows
- Most backend endpoints are still scaffolded with `501 NOT_IMPLEMENTED` responses
  - remaining work is quality/parity hardening, not missing route scaffolds

## Next step for full web parity

Replace Tauri `invoke(...)` commands with HTTP API endpoints and move media/export/segmentation execution into a backend worker service.
