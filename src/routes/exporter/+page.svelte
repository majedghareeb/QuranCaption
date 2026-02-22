<script lang="ts">
	import { PredefinedSubtitleClip, type AssetClip } from '$lib/classes/Clip.svelte';
	import { VerseRange } from '$lib/classes/VerseRange.svelte';
	import Timeline from '$lib/components/projectEditor/timeline/Timeline.svelte';
	import VideoPreview from '$lib/components/projectEditor/videoPreview/VideoPreview.svelte';
	import { globalState } from '$lib/runes/main.svelte';
	import { ProjectService } from '$lib/services/ProjectService';
	import { invokeBridge } from '$lib/platform/bridge';
	import { isTauri } from '$lib/platform/runtime';
	import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
	import { listen } from '@tauri-apps/api/event';
	import { onMount } from 'svelte';
	import { LogicalPosition } from '@tauri-apps/api/dpi';
	import { getCurrentWebview } from '@tauri-apps/api/webview';
	import { appDataDir, join } from '@tauri-apps/api/path';
	import ExportService, { type ExportProgress } from '$lib/services/ExportService';
	import { getAllWindows } from '@tauri-apps/api/window';
	import Exportation, { ExportState } from '$lib/classes/Exportation.svelte';
	import toast from 'svelte-5-french-toast';
	import DomToImage from 'dom-to-image';
	import SubtitleClip from '$lib/components/projectEditor/timeline/track/SubtitleClip.svelte';
	import { ClipWithTranslation, CustomTextClip, SilenceClip } from '$lib/classes/Clip.svelte';
	import QPCFontProvider from '$lib/services/FontProvider';
	import { AssetType } from '$lib/classes/enums';

	// Indique si l'enregistrement a commencé
	let readyToExport = $state(false);

	// Contient l'ID de l'export
	let exportId = '';

	// VideoPreview
	let videoPreview: VideoPreview | undefined = $state(undefined);

	// Récupère les données d'export de la vidéo
	let exportData: Exportation | undefined;

	// Durée de chunk calculée dynamiquement basée sur chunkSize (1-200)
	// chunkSize = 1 -> 30s, chunkSize = 50 -> 2min30, chunkSize = 200 -> 10min
	let CHUNK_DURATION = 0; // Sera calculé dans onMount

	// Stores the server-side path of the final exported video (web only)
	let finalExportedFilePath = '';

	// Triggers a browser download of the exported video file (web only)
	function triggerWebDownload(serverFilePath: string) {
		if (!serverFilePath) return;
		const fileName = serverFilePath.split('/').pop() || 'export.mp4';
		const downloadUrl = `/api/files/stream?path=${encodeURIComponent(serverFilePath)}`;
		const a = document.createElement('a');
		a.href = downloadUrl;
		a.download = fileName;
		a.style.display = 'none';
		document.body.appendChild(a);
		a.click();
		setTimeout(() => document.body.removeChild(a), 1000);
	}

	function collectTrackAssetPaths(clips: any[]): string[] {
		const paths: string[] = [];

		for (const clip of clips || []) {
			const assetId = clip?.assetId;
			if (assetId === undefined || assetId === null) continue;
			try {
				const asset = globalState.currentProject!.content.getAssetById(assetId);
				const filePath = asset?.filePath;
				if (typeof filePath === 'string' && filePath.trim().length > 0) {
					paths.push(filePath);
				}
			} catch {
				// Skip clips that reference missing assets.
			}
		}

		return paths;
	}

	type ExportCaptureTimings = {
		uniqueSorted: number[];
		imgWithNothingShown: { [surah: number]: number };
		blankImgs: { [surah: number]: number[] };
		duplicableTimings: Map<number, number>;
		overlayRefreshTimings?: number[];
		captureEveryFrame?: boolean;
	};

	type NativeRenderVideoSegment = {
		type: 'video' | 'image' | 'color';
		path?: string;
		timelineStartMs: number;
		sourceStartMs: number;
		durationMs: number;
	};

	type NativeRenderTextStyle = {
		fontFamily: string;
		fontSize: number;
		textColor: string;
		outlineColor: string;
		outlineWidth: number;
		shadowSize: number;
		bold: boolean;
		italic: boolean;
		letterSpacing: number;
		lineHeight: number;
		posX: number;
		posY: number;
	};

	type NativeRenderSubtitleEvent = {
		target: string;
		text: string;
		startMs: number;
		endMs: number;
		fadeInMs: number;
		fadeOutMs: number;
		layer: number;
	};

	type NativeRenderPlan = {
		engine: 'ffmpeg_native_v1';
		width: number;
		height: number;
		durationMs: number;
		videoSegments: NativeRenderVideoSegment[];
		subtitleStyles: Record<string, NativeRenderTextStyle>;
		subtitleEvents: NativeRenderSubtitleEvent[];
	};

	type ExportEncodingProfile = {
		speed: 'fast' | 'balanced' | 'quality';
		preferHardware?: boolean;
	};

	function hasAnimatedVideoBackgroundInRange(rangeStart: number, rangeEnd: number): boolean {
		return (globalState.getVideoTrack?.clips || []).some((clip: any) => {
			const startTime = Number(clip?.startTime);
			const endTime = Number(clip?.endTime);
			const duration = Number(clip?.duration);
			if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) return false;
			if (!Number.isFinite(duration) || duration <= 0) return false;
			return endTime >= rangeStart && startTime <= rangeEnd;
		});
	}

	function getCaptureStepMs(): number {
		const fps = Math.max(1, Number(exportData?.fps || 30));
		return Math.max(1, Math.round(1000 / fps));
	}

	function getWebExportEncodingProfile(): ExportEncodingProfile {
		const selected = String(globalState.getExportState.renderSpeed || 'balanced').toLowerCase();
		if (selected === 'hardware_fast') {
			return { speed: 'fast', preferHardware: true };
		}
		if (selected === 'fast' || selected === 'quality') {
			return { speed: selected };
		}
		return { speed: 'balanced' };
	}

	let webCaptureCanvas: HTMLCanvasElement | null = null;
	let webCaptureContext: CanvasRenderingContext2D | null = null;
	let cachedOverlayImage: HTMLImageElement | null = null;

	function resetWebCaptureCache() {
		webCaptureCanvas = null;
		webCaptureContext = null;
		cachedOverlayImage = null;
	}

	function clamp(value: number, min: number, max: number): number {
		return Math.min(max, Math.max(min, value));
	}

	function getNativeTextStyle(target: string, width: number, height: number): NativeRenderTextStyle {
		const fontFamily = String(globalState.getStyle(target as any, 'font-family')?.value || 'Noto Sans');
		const fontSize = Number(globalState.getStyle(target as any, 'font-size')?.value || 60);
		const textColor = String(globalState.getStyle(target as any, 'text-color')?.value || '#FFFFFF');
		const outlineEnabled = Boolean(globalState.getStyle(target as any, 'outline-enable')?.value);
		const outlineWidth = outlineEnabled
			? Number(globalState.getStyle(target as any, 'text-outline')?.value || 0)
			: 0;
		const outlineColor = String(
			globalState.getStyle(target as any, 'text-outline-color')?.value || '#000000'
		);
		const shadowEnabled = Boolean(globalState.getStyle(target as any, 'shadow-enable')?.value);
		const shadowSize = shadowEnabled
			? Number(globalState.getStyle(target as any, 'text-shadow')?.value || 0)
			: 0;
		const fontWeight = String(globalState.getStyle(target as any, 'font-weight')?.value || 'normal');
		const italic = Boolean(globalState.getStyle(target as any, 'enable-italic')?.value);
		const letterSpacing = Number(globalState.getStyle(target as any, 'letter-spacing')?.value || 0);
		const lineHeight = Number(globalState.getStyle(target as any, 'line-height')?.value || 1.2);
		const horizontal = Number(globalState.getStyle(target as any, 'horizontal-position')?.value || 0);
		const vertical = Number(globalState.getStyle(target as any, 'vertical-position')?.value || 0);
		const reactiveY = Number(globalState.getStyle(target as any, 'reactive-y-position')?.value || 0);
		const posX = Math.round(width / 2 + horizontal);
		const posY = Math.round(height / 2 + vertical + reactiveY);

		return {
			fontFamily,
			fontSize: Math.max(8, Math.round(fontSize)),
			textColor,
			outlineColor,
			outlineWidth: Math.max(0, outlineWidth),
			shadowSize: Math.max(0, shadowSize),
			bold: fontWeight === 'bold' || fontWeight === 'bolder',
			italic,
			letterSpacing,
			lineHeight,
			posX: clamp(posX, 0, width),
			posY: clamp(posY, 0, height)
		};
	}

	function getArabicTextForNativeEvent(clip: SubtitleClip | PredefinedSubtitleClip): string {
		const baseText = clip.getText() || '';
		const showDecorativeBrackets = Boolean(
			globalState.getStyle('arabic', 'show-decorative-brackets')?.value
		);
		if (!showDecorativeBrackets || !baseText.trim()) return baseText;
		return '\uFD3E\u2009' + baseText + '\u2009\uFD3F';
	}

	function getNativeRenderPlanUnsupportedReason(): string | null {
		if (isTauri) return 'Native ffmpeg renderer is only used in web mode.';
		if ((globalState.getCustomClipTrack?.clips || []).length > 0)
			return 'Custom text/image clips are not yet supported in native ffmpeg mode.';
		if (Boolean(globalState.getStyle('global', 'overlay-enable')?.value))
			return 'Global overlay is not yet supported in native ffmpeg mode.';
		if (Boolean(globalState.getStyle('global', 'show-surah-name')?.value))
			return 'Surah name overlay is not yet supported in native ffmpeg mode.';
		if (Boolean(globalState.getStyle('global', 'show-reciter-name')?.value))
			return 'Reciter name overlay is not yet supported in native ffmpeg mode.';
		if (Boolean(globalState.getStyle('global', 'show-verse-number')?.value))
			return 'Verse number overlay is not yet supported in native ffmpeg mode.';

		const arabicFont = String(globalState.getStyle('arabic', 'font-family')?.value || '');
		if (arabicFont === 'QPC1' || arabicFont === 'QPC2') {
			return 'QPC fonts are not yet supported in native ffmpeg mode.';
		}

		for (const clip of globalState.getSubtitleTrack.clips || []) {
			if (
				clip instanceof ClipWithTranslation &&
				typeof clip.getAssociatedImagePath === 'function' &&
				clip.getAssociatedImagePath()
			) {
				return 'Subtitle associated images are not yet supported in native ffmpeg mode.';
			}
		}

		return null;
	}

	function collectNativeVideoSegments(
		exportStart: number,
		exportEnd: number,
		durationMs: number
	): NativeRenderVideoSegment[] {
		const segments: NativeRenderVideoSegment[] = [];
		const videoTrack = globalState.getVideoTrack;
		const clips = (videoTrack?.clips || []) as any[];
		const currentProject = globalState.currentProject;
		if (!currentProject) return segments;

		// Special case: single image background clip (duration 0) shown for the whole export.
		if (clips.length === 1) {
			const onlyClip = clips[0];
			const onlyAsset = currentProject.content.getAssetById(onlyClip?.assetId);
			if (onlyClip?.endTime === 0 && onlyAsset?.type === AssetType.Image) {
				segments.push({
					type: 'image',
					path: String(onlyAsset.filePath),
					timelineStartMs: 0,
					sourceStartMs: 0,
					durationMs
				});
				return segments;
			}
		}

		for (const clip of clips) {
			const clipStart = Number(clip?.startTime);
			const clipEnd = Number(clip?.endTime);
			if (!Number.isFinite(clipStart) || !Number.isFinite(clipEnd)) continue;

			const overlapStart = Math.max(exportStart, clipStart);
			const overlapEnd = Math.min(exportEnd, clipEnd);
			const overlapDuration = overlapEnd - overlapStart;
			if (overlapDuration <= 0) continue;

			const asset = currentProject.content.getAssetById(clip?.assetId);
			if (!asset?.filePath) continue;
			if (asset.type !== AssetType.Video && asset.type !== AssetType.Image) continue;

			segments.push({
				type: asset.type === AssetType.Image ? 'image' : 'video',
				path: String(asset.filePath),
				timelineStartMs: Math.max(0, Math.round(overlapStart - exportStart)),
				sourceStartMs: Math.max(0, Math.round(overlapStart - clipStart)),
				durationMs: Math.max(1, Math.round(overlapDuration))
			});
		}

		if (segments.length === 0) {
			segments.push({
				type: 'color',
				timelineStartMs: 0,
				sourceStartMs: 0,
				durationMs
			});
		}

		return segments.sort((a, b) => a.timelineStartMs - b.timelineStartMs);
	}

	function buildNativeRenderPlan(
		exportStart: number,
		exportEnd: number,
		totalDuration: number
	): NativeRenderPlan | null {
		const unsupportedReason = getNativeRenderPlanUnsupportedReason();
		if (unsupportedReason) {
			console.log('Native ffmpeg export disabled:', unsupportedReason);
			return null;
		}

		if (!exportData) return null;
		const width = Number(exportData.videoDimensions.width);
		const height = Number(exportData.videoDimensions.height);
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
			return null;
		}

		const subtitleStyles: Record<string, NativeRenderTextStyle> = {};
		const subtitleEvents: NativeRenderSubtitleEvent[] = [];
		const fadeDuration = Math.max(
			0,
			Math.round(Number(globalState.getStyle('global', 'fade-duration')?.value || 0))
		);

		const ensureStyle = (target: string) => {
			if (!subtitleStyles[target]) {
				subtitleStyles[target] = getNativeTextStyle(target, width, height);
			}
		};

		for (const clip of globalState.getSubtitleTrack.clips || []) {
			const clipStart = Number((clip as any)?.startTime);
			const clipEnd = Number((clip as any)?.endTime);
			if (!Number.isFinite(clipStart) || !Number.isFinite(clipEnd)) continue;
			if (clipEnd <= exportStart || clipStart >= exportEnd) continue;
			if (clip instanceof SilenceClip) continue;

			const eventStart = Math.max(exportStart, clipStart) - exportStart;
			const eventEnd = Math.min(exportEnd, clipEnd) - exportStart;
			if (eventEnd <= eventStart) continue;

			const eventDuration = Math.max(1, Math.round(eventEnd - eventStart));
			const fade = Math.min(fadeDuration, Math.floor(eventDuration / 2));

			if (
				Boolean(globalState.getStyle('arabic', 'show-subtitles')?.value) &&
				(clip instanceof SubtitleClip || clip instanceof PredefinedSubtitleClip)
			) {
				const text = getArabicTextForNativeEvent(clip).trim();
				if (text) {
					ensureStyle('arabic');
					subtitleEvents.push({
						target: 'arabic',
						text,
						startMs: Math.round(eventStart),
						endMs: Math.round(eventEnd),
						fadeInMs: fade,
						fadeOutMs: fade,
						layer: 2
					});
				}
			}

			if (clip instanceof ClipWithTranslation) {
				const translations = (clip as any).translations || {};
				for (const [edition, translation] of Object.entries(translations)) {
					if (!globalState.getVideoStyle.doesTargetStyleExist(edition)) continue;
					if (!Boolean(globalState.getStyle(edition as any, 'show-subtitles')?.value)) continue;
					const translationText =
						(translation as any)?.type === 'verse' && clip instanceof SubtitleClip
							? (translation as any).getText(edition, clip)
							: (translation as any).getText?.();

					const text = String(translationText || '').trim();
					if (!text) continue;
					ensureStyle(edition);
					subtitleEvents.push({
						target: edition,
						text,
						startMs: Math.round(eventStart),
						endMs: Math.round(eventEnd),
						fadeInMs: fade,
						fadeOutMs: fade,
						layer: 1
					});
				}
			}
		}

		if (subtitleEvents.length === 0) return null;

		return {
			engine: 'ffmpeg_native_v1',
			width,
			height,
			durationMs: Math.max(1, Math.round(totalDuration)),
			videoSegments: collectNativeVideoSegments(exportStart, exportEnd, Math.round(totalDuration)),
			subtitleStyles,
			subtitleEvents
		};
	}

	async function exportProgress(event: any) {
		const data = event.payload as {
			progress?: number;
			current_time: number;
			total_time?: number;
			export_id: string;
			chunk_index?: number;
		};

		// Vérifie que c'est bien pour cette exportation
		if (data.export_id !== exportId) return;

		if (data.progress !== null && data.progress !== undefined) {
			console.log(
				`Export Progress: ${data.progress.toFixed(1)}% (${data.current_time.toFixed(1)}s / ${data.total_time?.toFixed(1)}s)`
			);

			const chunkIndex = data.chunk_index || 0;
			const totalDuration = exportData!.videoEndTime - exportData!.videoStartTime;
			const totalChunks = Math.ceil(totalDuration / CHUNK_DURATION);

			// Calculer le pourcentage global et le temps actuel global
			let globalProgress: number;
			let globalCurrentTime: number;

			if (data.chunk_index !== undefined) {
				// Mode chunked export
				// Chaque chunk représente une portion égale du pourcentage total
				// Calcul donc le pourcentage global basé sur le chunk actuel et son progrès
				const chunkProgressWeight = 100 / totalChunks;
				const baseProgress = chunkIndex * chunkProgressWeight;
				const chunkLocalProgress = (data.progress / 100) * chunkProgressWeight;
				globalProgress = baseProgress + chunkLocalProgress;

				// Calculer le temps global basé sur la position du chunk et son progrès
				const chunkDuration = Math.min(CHUNK_DURATION, totalDuration - chunkIndex * CHUNK_DURATION);
				const chunkLocalTime = (data.current_time / (data.total_time || 1)) * chunkDuration;
				globalCurrentTime = chunkIndex * CHUNK_DURATION + chunkLocalTime;
			} else {
				// Mode export normal (sans chunks)
				globalProgress = data.progress;
				globalCurrentTime = data.current_time * 1000; // Convertir de secondes en millisecondes
			}

			emitProgress({
				exportId: Number(exportId),
				progress: globalProgress,
				currentState: ExportState.CreatingVideo,
				currentTime: globalCurrentTime
			} as ExportProgress);
		} else {
			console.log(`Export Processing: ${data.current_time.toFixed(1)}s elapsed`);
		}
	}

	async function exportComplete(event: any) {
		const data = event.payload as { filename: string; exportId: string; chunkIndex?: number };

		// Vérifie que c'est bien pour cette exportation
		if (data.exportId !== exportId) return;

		console.log(`✅ Export complete! File saved as: ${data.filename}`);

		// Si c'est un chunk, ne pas émettre 100% maintenant (ça sera fait à la fin de tous les chunks)
		if (data.chunkIndex === undefined) {
			// Export normal (sans chunks) - émettre 100%
			await emitProgress({
				exportId: Number(exportId),
				progress: 100,
				currentState: ExportState.Exported
			} as ExportProgress);
		} else {
			// Export en chunks - juste logger la completion du chunk
			console.log(`✅ Chunk ${data.chunkIndex} completed`);
		}
	}

	async function exportError(event: any) {
		const error = event.payload as { error: string; export_id: string };
		console.error(`❌ Export failed: ${error}`);

		if (error.export_id !== exportId) return;

		emitProgress({
			exportId: Number(exportId),
			progress: 100,
			currentState: ExportState.Error,
			errorLog: error.error
		} as ExportProgress);
	}

	async function emitProgress(progress: ExportProgress) {
		if (isTauri) {
			(await getAllWindows()).find((w) => w.label === 'main')!.emit('export-progress-main', progress);
			return;
		}

		// Cross-tab communication for Web environment
		try {
			const channel = new BroadcastChannel('export-progress-channel');
			channel.postMessage({ type: 'export-progress-main', payload: progress });
		} catch (e) {
			console.warn('BroadcastChannel not supported', e);
		}

		// Auto-download the video file when export completes (web only)
		if (progress.currentState === ExportState.Exported && finalExportedFilePath) {
			triggerWebDownload(finalExportedFilePath);
		}

		const exportation = ExportService.findExportById(progress.exportId);
		if (!exportation) return;
		exportation.percentageProgress = progress.progress ?? exportation.percentageProgress;
		exportation.currentState = progress.currentState ?? exportation.currentState;
		exportation.currentTreatedTime = progress.currentTime ?? exportation.currentTreatedTime;
		if (progress.errorLog) exportation.errorLog = progress.errorLog;
	}

	function mapBackendStateToExportState(state?: string): ExportState {
		switch (state) {
			case 'Initializing...':
				return ExportState.Initializing;
			case 'Exported':
				return ExportState.Exported;
			case 'Error':
				return ExportState.Error;
			case 'Canceled':
				return ExportState.Canceled;
			case 'Creating Video':
			default:
				return ExportState.CreatingVideo;
		}
	}

	function startWebExportProgressPolling(totalDurationMs: number, offsetMs: number = 0): () => void {
		let stopped = false;
		const tick = async () => {
			if (stopped) return;
			try {
				const response = await fetch(`/api/export/progress?exportId=${encodeURIComponent(exportId)}`);
				if (!response.ok) return;
				const payload = (await response.json()) as {
					state?: string;
					progress?: number;
					currentTime?: number;
					totalTime?: number;
					errorLog?: string;
					done?: boolean;
				};

				const backendCurrent = Math.max(0, payload.currentTime ?? 0);
				const globalCurrent = Math.min(totalDurationMs, offsetMs + backendCurrent);
				const progress =
					totalDurationMs > 0
						? Math.max(0, Math.min(100, (globalCurrent / totalDurationMs) * 100))
						: Math.max(0, Math.min(100, payload.progress ?? 0));

				await emitProgress({
					exportId: Number(exportId),
					progress,
					currentState: mapBackendStateToExportState(payload.state),
					currentTime: globalCurrent,
					totalTime: totalDurationMs,
					errorLog: payload.errorLog
				} as ExportProgress);

				if (payload.done) {
					stopped = true;
				}
			} catch (error) {
				console.warn('Web export progress polling failed:', error);
			}
		};

		const timer = setInterval(tick, 500);
		void tick();

		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}

	onMount(async () => {
		// Écoute les événements de progression d'export donné par Rust
		if (isTauri) {
			listen('export-progress', exportProgress);
			listen('export-complete', exportComplete);
			listen('export-error', exportError);
		}

		// Récupère l'id de l'export, qui est en paramètre d'URL
		const id = new URLSearchParams(window.location.search).get('id');
		if (id) {
			exportId = id;

			// Récupère le projet correspondant à cette ID (dans le dossier export, paramètre inExportFolder: true)
			globalState.currentProject = await ExportService.loadProject(Number(id));
			await QPCFontProvider.loadQPC2Data();

			// Créer le dossier d'export s'il n'existe pas
			if (isTauri) {
				const { mkdir, BaseDirectory } = await import('@tauri-apps/plugin-fs');
				await mkdir(await join(ExportService.exportFolder, exportId), {
					baseDir: BaseDirectory.AppData,
					recursive: true
				});
			}

			// Supprime le fichier projet JSON
			ExportService.deleteProjectFile(Number(id));

			// Récupère les données d'export
			exportData = ExportService.findExportById(Number(id))!;

			// Prépare les paramètres pour exporter la vidéo
			globalState.getVideoPreviewState.isFullscreen = true; // Met la vidéo en plein écran
			globalState.getVideoPreviewState.isPlaying = false; // Met la vidéo en pause
			// Web export captures DOM frames, so media must stay visible in preview.
			// Tauri keeps previous behavior (overlay-only capture, media merged natively).
			globalState.getVideoPreviewState.showVideosAndAudios = isTauri;
			// Met le curseur au début du startTime voulu pour l'export
			globalState.getTimelineState.cursorPosition = globalState.getExportState.videoStartTime;
			globalState.getTimelineState.movePreviewTo = globalState.getExportState.videoStartTime;
			// Hide waveform: consomme des ressources inutilement
			if (globalState.settings) globalState.settings.persistentUiState.showWaveforms = false;
			// Divise par 2 le fade duration pour l'export (car l'export le rallonge par deux, ne pas demander pourquoi)
			globalState.getStyle('global', 'fade-duration')!.value =
				(globalState.getStyle('global', 'fade-duration')!.value as number) / 2;

			// Calculer CHUNK_DURATION basé sur chunkSize (1-200)
			// Formule linéaire: chunkSize=1 -> 30s, chunkSize=50 -> 2min30, chunkSize=200 -> 10min
			const chunkSize = globalState.getExportState.chunkSize;
			const minDuration = 30 * 1000; // 30 secondes en ms
			const maxDuration = 10 * 60 * 1000; // 10 minutes en ms
			CHUNK_DURATION = minDuration + ((chunkSize - 1) / (200 - 1)) * (maxDuration - minDuration);

			console.log(
				`Chunk size: ${chunkSize}, Chunk duration: ${CHUNK_DURATION}ms (${CHUNK_DURATION / 1000}s)`
			);

			// Enlève tout les styles de position de la vidéo
			let videoElement: HTMLElement;
			// Attend que l'élément soit prêt
			do {
				await new Promise((resolve) => setTimeout(resolve, 100));
				videoElement = document.getElementById('video-preview-section') as HTMLElement;
				videoElement.style.objectFit = 'cover';
				videoElement.style.top = '0';
				videoElement.style.left = '0';
				videoElement.style.width = '100%';
				videoElement.style.height = '100%';
			} while (!videoElement);

			// Attend 2 secondes que tout soit prêt
			await new Promise((resolve) => setTimeout(resolve, 2000));

			readyToExport = true;

			// Démarrer l'export
			await startExport();
		}
	});

	async function startExport() {
		if (!exportData) return;
		resetWebCaptureCache();

		const exportStart = Math.round(exportData.videoStartTime);
		const exportEnd = Math.round(exportData.videoEndTime);
		const totalDuration = exportEnd - exportStart;

		console.log(`Export duration: ${totalDuration}ms (${totalDuration / 1000 / 60} minutes)`);

		// Fast path: server-side ffmpeg render from timeline data (no frame-by-frame screenshots).
		if (!isTauri) {
			const nativeRenderPlan = buildNativeRenderPlan(exportStart, exportEnd, totalDuration);
			if (nativeRenderPlan) {
				console.log('Using native ffmpeg export path.');
				await handleNativeFfmpegExport(exportStart, totalDuration, nativeRenderPlan);
				return;
			}
		}

		// Si la durée est supérieure à 10 minutes, on découpe en chunks
		if (totalDuration > CHUNK_DURATION) {
			console.log('Duration > 10 minutes, using chunked export');
			await handleChunkedExport(exportStart, exportEnd, totalDuration);
		} else {
			console.log('Duration <= 10 minutes, using normal export');
			await handleNormalExport(exportStart, exportEnd, totalDuration);
		}
	}

	async function handleChunkedExport(
		exportStart: number,
		exportEnd: number,
		totalDuration: number
	) {
		// Calculer les chunks en s'arrêtant au prochain fade-out après 10 minutes
		const chunkInfo = calculateChunksWithFadeOut(exportStart, exportEnd);
		const generatedVideoFiles: string[] = [];

		console.log(`Splitting into ${chunkInfo.chunks.length} chunks`);
		chunkInfo.chunks.forEach((chunk, i) => {
			console.log(`Chunk ${i + 1}: ${chunk.start} -> ${chunk.end} (${chunk.end - chunk.start}ms)`);
		});
		// PHASE 1: Génération de TOUS les screenshots (0 à 100% du progrès total)
		console.log('=== PHASE 1: Génération de tous les screenshots ===');
		for (let chunkIndex = 0; chunkIndex < chunkInfo.chunks.length; chunkIndex++) {
			const chunk = chunkInfo.chunks[chunkIndex];
			const chunkImageFolder = `chunk_${chunkIndex}`;

			// Créer le dossier d'images pour ce chunk
			await createChunkImageFolder(chunkImageFolder);

			// Générer les images pour ce chunk
			await generateImagesForChunk(
				chunkIndex,
				chunk.start,
				chunk.end,
				chunkImageFolder,
				chunkInfo.chunks.length,
				0, // phase start (0%)
				100 // phase end (100%)
			);
		}

		// PHASE 2: Génération de TOUTES les vidéos
		console.log('=== PHASE 2: Génération de toutes les vidéos ===');

		// Initialiser l'état avant l'export vidéo
		emitProgress({
			exportId: Number(exportId),
			progress: 0,
			currentState: ExportState.Initializing,
			currentTime: 0,
			totalTime: totalDuration
		} as ExportProgress);

		let chunkFolders = [];

		for (let chunkIndex = 0; chunkIndex < chunkInfo.chunks.length; chunkIndex++) {
			const chunk = chunkInfo.chunks[chunkIndex];
			const chunkImageFolder = `chunk_${chunkIndex}`;
			chunkFolders.push(chunkImageFolder);
			const chunkActualDuration = chunk.end - chunk.start;

			// Générer la vidéo pour ce chunk
			const chunkVideoPath = await generateVideoForChunk(
				chunkIndex,
				chunkImageFolder,
				chunk.start,
				chunkActualDuration
			);

			generatedVideoFiles.push(chunkVideoPath);
		}

		// PHASE 3: Concaténation
		console.log('=== PHASE 3: Concaténation des vidéos ===');

		// Combiner toutes les vidéos en une seule
		console.log('Concatenating all chunk videos:', generatedVideoFiles);

		await concatenateVideos(generatedVideoFiles);

		// Nettoyage final
		await finalCleanup();

		emitProgress({
			exportId: Number(exportId),
			progress: 100,
			currentState: ExportState.Exported,
			currentTime: totalDuration,
			totalTime: totalDuration
		} as ExportProgress);
	}

	async function createChunkImageFolder(chunkImageFolder: string) {
		const chunkPath = await join(ExportService.exportFolder, exportId, chunkImageFolder);
		if (isTauri) {
			const { mkdir, BaseDirectory } = await import('@tauri-apps/plugin-fs');
			await mkdir(chunkPath, {
				baseDir: BaseDirectory.AppData,
				recursive: true
			});
		}
		console.log(`Created chunk folder: ${chunkPath}`);
	}

	async function generateImagesForChunk(
		chunkIndex: number,
		chunkStart: number,
		chunkEnd: number,
		chunkImageFolder: string,
		totalChunks: number,
		phaseStartProgress: number = 0,
		phaseEndProgress: number = 100
	) {
		const fadeDuration = Math.round(
			globalState.getStyle('global', 'fade-duration')!.value as number
		);

		// Calculer les timings pour ce chunk spécifique
		const chunkTimings = calculateTimingsForRange(chunkStart, chunkEnd);
		const isContinuousCapture = chunkTimings.captureEveryFrame === true;
		const overlayRefreshTimings = (chunkTimings.overlayRefreshTimings || [])
			.slice()
			.sort((a, b) => a - b);
		let overlayRefreshIndex = 0;

		console.log(`Chunk ${chunkIndex}: ${chunkTimings.uniqueSorted.length} screenshots to take`);

		let i = 0;
		let base = -fadeDuration; // Pour compenser le fade-in du début

		for (const timing of chunkTimings.uniqueSorted) {
			// Calculer l'index de l'image dans ce chunk (recommence à 0)
			const imageIndex = isContinuousCapture
				? Math.max(Math.round(timing - chunkStart), 0)
				: Math.max(Math.round(timing - chunkStart + base), 0);

			if (isContinuousCapture) {
				globalState.getTimelineState.movePreviewTo = timing;
				globalState.getTimelineState.cursorPosition = timing;
				if (!isTauri) {
					await waitForVideoFrameAtTiming(timing);
				} else {
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
				let refreshOverlay = i === 0;
				while (
					overlayRefreshIndex < overlayRefreshTimings.length &&
					overlayRefreshTimings[overlayRefreshIndex] <= timing
				) {
					refreshOverlay = true;
					overlayRefreshIndex++;
				}
				await takeScreenshot(`${imageIndex}`, chunkImageFolder, { refreshOverlay });
			} else {
				// Vérifie si ce timing doit être dupliqué depuis un autre
				const sourceTimingForDuplication = Array.from(chunkTimings.duplicableTimings.entries()).find(
					([target, source]) => target === timing // target = timing qui doit être dupliqué
				)?.[1];

				// Si c'est dupliquable
				if (sourceTimingForDuplication !== undefined) {
					// Ce timing peut être dupliqué depuis sourceTimingForDuplication
					const sourceIndex = Math.max(
						Math.round(sourceTimingForDuplication - chunkStart - fadeDuration),
						0
					);
					// Prend que un seul screenshot et le duplique
					await duplicateScreenshot(`${sourceIndex}`, imageIndex, chunkImageFolder);
				} else if (
					hasTiming(chunkTimings.blankImgs, timing).hasIt &&
					hasBlankImg(
						chunkTimings.imgWithNothingShown,
						hasTiming(chunkTimings.blankImgs, timing).surah!
					)
				) {
					// Récupérer le numéro de sourate pour ce timing
					const surahInfo = hasTiming(chunkTimings.blankImgs, timing);
					console.log(`Duplicating blank image for surah ${surahInfo.surah} at timing ${timing}`);

					await duplicateScreenshot(`blank_${surahInfo.surah}`, imageIndex, chunkImageFolder);
					console.log('Duplicating screenshot instead of taking new one at', timing);
				} else {
					// Important: le +1 sinon le svg de la sourate est le mauvais
					globalState.getTimelineState.movePreviewTo = timing;
					globalState.getTimelineState.cursorPosition = timing;

					// si la difference entre timing et celui juste avant est grand, attendre un peu plus
					await wait(timing);

					await takeScreenshot(`${imageIndex}`, chunkImageFolder);

					// Vérifier si ce timing correspond à une image blank de référence pour une sourate
					for (const [surahStr, blankTiming] of Object.entries(chunkTimings.imgWithNothingShown)) {
						if (timing === blankTiming) {
							// monte de 1 le timing pour avoir le svg correct
							globalState.getTimelineState.movePreviewTo = timing - 1;
							globalState.getTimelineState.cursorPosition = timing - 1;
							await wait(timing - 1);
							const surahNum = Number(surahStr);
							console.log(`Creating blank image for surah ${surahNum} at timing ${timing}`);
							await takeScreenshot(`blank_${surahNum}`);
							console.log(`Blank image created for surah ${surahNum} at timing ${timing}`);
							break; // Une seule sourate par timing
						}
					}

					console.log(
						`Chunk ${chunkIndex}: Screenshot taken at timing ${timing} -> image ${imageIndex}`
					);
				}
			}

			if (!isContinuousCapture) {
				base += fadeDuration;
			}
			i++;

			// Progress pour ce chunk dans la phase spécifiée
			const chunkImageProgress = (i / chunkTimings.uniqueSorted.length) * 100;
			const chunkPhaseProgress = (chunkIndex * 100 + chunkImageProgress) / totalChunks;
			const globalProgress =
				phaseStartProgress + (chunkPhaseProgress * (phaseEndProgress - phaseStartProgress)) / 100;

			emitProgress({
				exportId: Number(exportId),
				progress: globalProgress,
				currentState: ExportState.CapturingFrames,
				currentTime: timing - exportData!.videoStartTime,
				totalTime: exportData!.videoEndTime - exportData!.videoStartTime
			} as ExportProgress);
		}
	}

	async function generateVideoForChunk(
		chunkIndex: number,
		chunkImageFolder: string,
		chunkStart: number,
		chunkDuration: number
	): Promise<string> {
		const fadeDuration = Math.round(
			globalState.getStyle('global', 'fade-duration')!.value as number
		);

		const audios = collectTrackAssetPaths(globalState.getAudioTrack.clips);
		const videos = collectTrackAssetPaths(globalState.getVideoTrack.clips);

		const chunkVideoFileName = `chunk_${chunkIndex}_video.mp4`;
		const chunkFinalFilePath = await join(
			await appDataDir(),
			ExportService.exportFolder,
			exportId,
			chunkVideoFileName
		);

		console.log(`Generating video for chunk ${chunkIndex}: ${chunkFinalFilePath}`);

		let stopPolling: (() => void) | null = null;
		try {
			stopPolling = !isTauri
				? startWebExportProgressPolling(
						exportData!.videoEndTime - exportData!.videoStartTime,
						chunkStart - exportData!.videoStartTime
					)
				: null;
			let imgsFolder;
			if (isTauri) {
				imgsFolder = await join(
					await appDataDir(),
					ExportService.exportFolder,
					exportId,
					chunkImageFolder
				);
			} else {
				imgsFolder = `/tmp/quran_caption_exports/${ExportService.exportFolder}/${exportId}/${chunkImageFolder}`;
			}

			await invokeBridge('export_video', {
				exportId: exportId,
				imgsFolder,
				finalFilePath: chunkFinalFilePath,
				fps: exportData!.fps,
				fadeDuration: fadeDuration,
				startTime: Math.round(chunkStart), // Le startTime pour l'audio/vidéo de fond
				duration: Math.round(chunkDuration),
				audios: audios,
				videos: videos,
				chunkIndex: chunkIndex,
				blur: globalState.getStyle('global', 'overlay-blur')!.value as number,
				encodingProfile: !isTauri ? getWebExportEncodingProfile() : undefined
			});

			console.log(`✅ Chunk ${chunkIndex} video generated successfully`);
			return chunkFinalFilePath;
		} catch (e: any) {
			console.error(`❌ Error generating chunk ${chunkIndex} video:`, e);
			throw e;
		} finally {
			stopPolling?.();
		}
	}

	async function concatenateVideos(videoFilePaths: string[]) {
		console.log('Starting video concatenation...');

		try {
			const finalVideoPath = await invokeBridge<string>('concat_videos', {
				videoPaths: videoFilePaths,
				outputPath: exportData!.finalFilePath
			});

			console.log('✅ Videos concatenated successfully:', finalVideoPath);

			// Capture the final path for web auto-download
			if (!isTauri && finalVideoPath) {
				finalExportedFilePath = finalVideoPath;
			} else if (!isTauri) {
				finalExportedFilePath = exportData!.finalFilePath;
			}

			// Supprimer les vidéos de chunks individuelles
			for (const videoPath of videoFilePaths) {
				try {
					if (isTauri) {
						const { remove, BaseDirectory } = await import('@tauri-apps/plugin-fs');
						await remove(videoPath, { baseDir: BaseDirectory.AppData });
					} else {
						// Video paths are backend paths, so we can delete directly via bridge
						await invokeBridge('delete_file', { path: videoPath });
					}
					console.log(`Deleted chunk video: ${videoPath}`);
				} catch (e) {
					console.warn(`Could not delete chunk video ${videoPath}:`, e);
				}
			}
		} catch (e: any) {
			console.error('❌ Error concatenating videos:', e);
			emitProgress({
				exportId: Number(exportId),
				progress: 100,
				currentState: ExportState.Error,
				errorLog: JSON.stringify(e, Object.getOwnPropertyNames(e))
			} as ExportProgress);
			throw e;
		}
	}

	function hasTiming(
		blankImgs: { [surah: number]: number[] },
		t: number
	): {
		hasIt: boolean;
		surah: number | null;
	} {
		for (const [surahNumb, _timings] of Object.entries(blankImgs)) {
			if (_timings.includes(t)) return { hasIt: true, surah: Number(surahNumb) };
		}
		return { hasIt: false, surah: null };
	}

	function hasBlankImg(imgWithNothingShown: { [surah: number]: number }, surah: number): boolean {
		return imgWithNothingShown[surah] !== undefined;
	}

	async function handleNativeFfmpegExport(
		exportStart: number,
		totalDuration: number,
		renderPlan: NativeRenderPlan
	) {
		const audios = collectTrackAssetPaths(globalState.getAudioTrack.clips);
		let stopPolling: (() => void) | null = null;

		emitProgress({
			exportId: Number(exportId),
			progress: 0,
			currentState: ExportState.Initializing,
			currentTime: 0,
			totalTime: totalDuration
		} as ExportProgress);

		try {
			stopPolling = startWebExportProgressPolling(totalDuration, 0);
			const exportResult = await invokeBridge<string>('export_video', {
				exportId: exportId,
				finalFilePath: exportData!.finalFilePath,
				fps: exportData!.fps,
				startTime: exportStart,
				duration: Math.round(totalDuration),
				audios: audios,
				renderPlan,
				encodingProfile: !isTauri ? getWebExportEncodingProfile() : undefined
			});
			stopPolling?.();

			finalExportedFilePath = exportResult || exportData!.finalFilePath;

			emitProgress({
				exportId: Number(exportId),
				progress: 100,
				currentState: ExportState.Exported,
				currentTime: totalDuration,
				totalTime: totalDuration
			} as ExportProgress);
		} catch (e: any) {
			stopPolling?.();
			emitProgress({
				exportId: Number(exportId),
				progress: 100,
				currentState: ExportState.Error,
				errorLog: JSON.stringify(e, Object.getOwnPropertyNames(e))
			} as ExportProgress);
			throw e;
		}

		await finalCleanup();
	}

	async function handleNormalExport(exportStart: number, exportEnd: number, totalDuration: number) {
		const fadeDuration = Math.round(
			globalState.getStyle('global', 'fade-duration')!.value as number
		);

		// Calculer tous les timings nécessaires
		const timings = calculateTimingsForRange(exportStart, exportEnd);

		console.log(
			'Normal export - Timings:',
			timings.uniqueSorted.length,
			'screenshots',
			`(${timings.uniqueSorted[0]} -> ${timings.uniqueSorted[timings.uniqueSorted.length - 1]})`
		);

		let i = 0;
		let base = -fadeDuration;
		const isContinuousCapture = timings.captureEveryFrame === true;
		const overlayRefreshTimings = (timings.overlayRefreshTimings || [])
			.slice()
			.sort((a, b) => a - b);
		let overlayRefreshIndex = 0;

		for (const timing of timings.uniqueSorted) {
			const imageIndex = isContinuousCapture
				? Math.max(Math.round(timing - exportStart), 0)
				: Math.max(Math.round(timing - exportStart + base), 0);

			if (isContinuousCapture) {
				globalState.getTimelineState.movePreviewTo = timing;
				globalState.getTimelineState.cursorPosition = timing;
				if (!isTauri) {
					await waitForVideoFrameAtTiming(timing);
				} else {
					await new Promise((resolve) => setTimeout(resolve, 1));
				}
				let refreshOverlay = i === 0;
				while (
					overlayRefreshIndex < overlayRefreshTimings.length &&
					overlayRefreshTimings[overlayRefreshIndex] <= timing
				) {
					refreshOverlay = true;
					overlayRefreshIndex++;
				}
				await takeScreenshot(`${imageIndex}`, null, { refreshOverlay });
			} else {
				// Vérifier si ce timing peut être dupliqué depuis un autre
				const sourceTimingForDuplication = Array.from(timings.duplicableTimings.entries()).find(
					([target, source]) => target === timing
				)?.[1];

				if (sourceTimingForDuplication !== undefined) {
					// Ce timing peut être dupliqué depuis sourceTimingForDuplication
					const sourceIndex = Math.max(
						Math.round(sourceTimingForDuplication - exportStart - fadeDuration),
						0
					);
					await duplicateScreenshot(`${sourceIndex}`, imageIndex);
					console.log(
						`Optimisation - Duplicating screenshot from timing ${sourceTimingForDuplication} (image ${sourceIndex}) to timing ${timing} (image ${imageIndex})`
					);
				} else if (
					hasTiming(timings.blankImgs, timing).hasIt &&
					hasBlankImg(timings.imgWithNothingShown, hasTiming(timings.blankImgs, timing).surah!)
				) {
					// Récupérer le numéro de sourate pour ce timing
					const surahInfo = hasTiming(timings.blankImgs, timing);
					console.log(`Duplicating blank image for surah ${surahInfo.surah} at timing ${timing}`);

					await duplicateScreenshot(`blank_${surahInfo.surah}`, imageIndex);
					console.log('Duplicating screenshot instead of taking new one at', timing);
				} else {
					// Important: le +1 sinon le svg de la sourate est le mauvais
					globalState.getTimelineState.movePreviewTo = timing + 1;
					globalState.getTimelineState.cursorPosition = timing + 1;

					await wait(timing + 1);

					await takeScreenshot(`${imageIndex}`);

					// Vérifier si ce timing correspond à une image blank de référence pour une sourate
					for (const [surahStr, blankTiming] of Object.entries(timings.imgWithNothingShown)) {
						if (timing === blankTiming) {
							const surahNum = Number(surahStr);
							console.log(`Creating blank image for surah ${surahNum} at timing ${timing}`);
							await takeScreenshot(`blank_${surahNum}`);
							console.log(`Blank image created for surah ${surahNum} at timing ${timing}`);
							break; // Une seule sourate par timing
						}
					}

					console.log(`Normal export: Screenshot taken at timing ${timing} -> image ${imageIndex}`);
				}
			}

			if (!isContinuousCapture) {
				base += fadeDuration;
			}
			i++;

			emitProgress({
				exportId: Number(exportId),
				progress: (i / timings.uniqueSorted.length) * 100,
				currentState: ExportState.CapturingFrames,
				currentTime: timing - exportStart,
				totalTime: totalDuration
			} as ExportProgress);
		}

		await deleteBlankImages();

		// Générer la vidéo normale
		await generateNormalVideo(exportStart, totalDuration);

		// Nettoyage
		await finalCleanup();
	}

	/**
	 * Analyser l'état des custom clips à un moment donné
	 * Retourne un identifiant unique basé sur quels custom clips sont visibles
	 */
	function getCustomClipStateAt(timing: number): string {
		const visibleCustomClips: string[] = [];

		for (const ctClip of globalState.getCustomClipTrack?.clips || []) {
			// @ts-ignore
			const category = ctClip.category;
			if (!category) continue;

			const alwaysShow = (category.getStyle('always-show')?.value as number) || 0;
			// Ignorer les custom texts always visible comme demandé
			if (alwaysShow) continue;

			const startTime = category.getStyle('time-appearance')?.value as number;
			const endTime = category.getStyle('time-disappearance')?.value as number;
			if (startTime == null || endTime == null) continue;

			// Vérifier si ce custom text est visible au timing donné (inclusive des bornes)
			if (timing >= startTime && timing <= endTime) {
				// Créer une clé unique basée sur l'ID du clip et ses propriétés temporelles
				const uniqueKey = `${ctClip.id}-${startTime}-${endTime}`;
				visibleCustomClips.push(uniqueKey);
			}
		}

		// Retourner un hash des custom texts visibles, triés pour la cohérence
		const stateSignature = visibleCustomClips.sort().join('|');
		return stateSignature;
	}

	function calculateTimingsForRange(rangeStart: number, rangeEnd: number): ExportCaptureTimings {
		const fadeDuration = Math.round(
			globalState.getStyle('global', 'fade-duration')!.value as number
		);

		let timingsToTakeScreenshots: number[] = [rangeStart, rangeEnd];
		let imgWithNothingShown: { [surah: number]: number } = {}; // Timing où rien n'est affiché (pour dupliquer)
		let blankImgs: {
			[surah: number]: number[];
		} = {};
		// Map pour stocker les timings qui peuvent être dupliqués
		let duplicableTimings: Map<number, number> = new Map(); // source -> target

		function add(t: number | undefined) {
			if (t === undefined) return;
			if (t < rangeStart || t > rangeEnd) return;
			timingsToTakeScreenshots.push(Math.round(t));
		}

		// --- Sous-titres ---
		for (const clip of globalState.getSubtitleTrack.clips) {
			const { startTime, endTime } = clip as any;
			if (startTime == null || endTime == null) continue;
			if (endTime < rangeStart || startTime > rangeEnd) continue;
			const duration = endTime - startTime;
			if (duration <= 0) continue;

			if (!(clip instanceof SilenceClip)) {
				console.log('Processing subtitle clip:', clip);
				const fadeInEnd = Math.min(startTime + fadeDuration, endTime);
				const fadeOutStart = endTime - fadeDuration;

				// Vérifier si on peut optimiser les captures pour ce sous-titre
				// L'idée : si les custom clips visibles sont identiques entre fadeInEnd et fadeOutStart,
				// on peut prendre une seule capture et la dupliquer, économisant du temps
				if (fadeOutStart > startTime && fadeInEnd !== fadeOutStart) {
					// Récupère les customs clips visibles aux deux timings pour voir si possibilité de duplication
					const customClipStateAtFadeInEnd = getCustomClipStateAt(fadeInEnd);
					const customClipStateAtFadeOutStart = getCustomClipStateAt(fadeOutStart);

					// Si l'état des custom clips est identique, on peut dupliquer
					if (customClipStateAtFadeInEnd === customClipStateAtFadeOutStart) {
						add(fadeInEnd);
						// Ajoute à la map de duplication
						duplicableTimings.set(Math.round(fadeOutStart), Math.round(fadeInEnd));
					} else {
						// États différents, prendre les deux captures
						add(fadeInEnd);
						add(fadeOutStart);
					}
				} else {
					add(fadeInEnd);
					if (fadeOutStart > startTime) add(fadeOutStart);
				}

				add(endTime);
			} else {
				console.log('Silence clip detected, skipping fade-in/out timings.');

				if (
					imgWithNothingShown[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)] ===
					undefined
				) {
					add(endTime);
				} else {
					if (!blankImgs[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)])
						blankImgs[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)] = [];

					blankImgs[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)].push(
						Math.round(endTime)
					);
				}
			}

			if (
				!globalState.getCustomClipTrack?.clips.find((ctClip) => {
					// @ts-ignore
					const clip = ctClip as CustomTextClip;
					const alwaysShow = clip.category!.getStyle('always-show')!.value as boolean;

					if (alwaysShow) {
						return false;
					}

					return clip.startTime! <= endTime && clip.endTime! >= endTime;
				})
			) {
				if (
					imgWithNothingShown[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)] ===
					undefined
				) {
					console.log(
						'Ajout de limage blank pour sourate ',
						globalState.getSubtitleTrack.getCurrentSurah(clip.startTime),
						' au timing ',
						Math.round(endTime)
					);

					imgWithNothingShown[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)] =
						Math.round(endTime);
				} else {
					if (!blankImgs[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)])
						blankImgs[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)] = [];

					blankImgs[globalState.getSubtitleTrack.getCurrentSurah(clip.startTime)].push(
						Math.round(endTime)
					);
				}
			}
		}

		// --- Custom Texts ---
		for (const ctClip of globalState.getCustomClipTrack?.clips || []) {
			// @ts-ignore
			const category = ctClip.category;
			if (!category) continue;
			const alwaysShow = (category.getStyle('always-show')?.value as number) || 0;
			const startTime = category.getStyle('time-appearance')?.value as number;
			const endTime = category.getStyle('time-disappearance')?.value as number;
			if (startTime == null || endTime == null) continue;
			if (endTime < rangeStart || startTime > rangeEnd) continue;
			const duration = endTime - startTime;
			if (duration <= 0) continue;

			if (alwaysShow) {
				add(startTime);
				add(endTime);
				continue;
			}

			const ctFadeInEnd = Math.min(startTime + fadeDuration, endTime);
			add(ctFadeInEnd);

			const ctFadeOutStart = endTime - fadeDuration;
			if (ctFadeOutStart > startTime) add(ctFadeOutStart);

			add(endTime);
		}

		const uniqueSorted = Array.from(new Set(timingsToTakeScreenshots))
			.filter((t) => t >= rangeStart && t <= rangeEnd)
			.sort((a, b) => a - b);

		console.log(imgWithNothingShown, blankImgs);

		// If a moving video background is present, capture at regular frame intervals to keep motion smooth.
		// Overlay snapshots are refreshed only on sparse timings where subtitle/custom state changes.
		if (!isTauri && hasAnimatedVideoBackgroundInRange(rangeStart, rangeEnd)) {
			const stepMs = getCaptureStepMs();
			const denseTimings: number[] = [];
			for (let t = rangeStart; t <= rangeEnd; t += stepMs) {
				denseTimings.push(Math.round(t));
			}
			if (denseTimings[denseTimings.length - 1] !== Math.round(rangeEnd)) {
				denseTimings.push(Math.round(rangeEnd));
			}

			return {
				uniqueSorted: Array.from(new Set(denseTimings)).sort((a, b) => a - b),
				imgWithNothingShown,
				blankImgs,
				duplicableTimings,
				overlayRefreshTimings: uniqueSorted,
				captureEveryFrame: true
			};
		}

		return { uniqueSorted, imgWithNothingShown, blankImgs, duplicableTimings };
	}

	async function generateNormalVideo(exportStart: number, duration: number) {
		emitProgress({
			exportId: Number(exportId),
			progress: 0,
			currentState: ExportState.Initializing,
			currentTime: 0,
			totalTime: duration
		} as ExportProgress);

		const fadeDuration = Math.round(
			globalState.getStyle('global', 'fade-duration')!.value as number
		);

		const audios = collectTrackAssetPaths(globalState.getAudioTrack.clips);
		const videos = collectTrackAssetPaths(globalState.getVideoTrack.clips);

		console.log(exportData!.finalFilePath);

		// Supprimer les images blanks avant l'export vidéo
		await deleteBlankImages();

		let stopPolling: (() => void) | null = null;
		try {
			let imgsFolder;
			if (isTauri) {
				imgsFolder = await join(await appDataDir(), ExportService.exportFolder, exportId);
			} else {
				imgsFolder = `/tmp/quran_caption_exports/${ExportService.exportFolder}/${exportId}`;
			}

			stopPolling = !isTauri ? startWebExportProgressPolling(duration, 0) : null;
			const exportResult = await invokeBridge<string>('export_video', {
				exportId: exportId,
				imgsFolder,
				finalFilePath: exportData!.finalFilePath,
				fps: exportData!.fps,
				fadeDuration: fadeDuration,
				startTime: exportStart,
				duration: Math.round(duration),
				audios: audios,
				videos: videos,
				blur: globalState.getStyle('global', 'overlay-blur')!.value as number,
				encodingProfile: !isTauri ? getWebExportEncodingProfile() : undefined
			});
			stopPolling?.();

			// Store the server-side file path so the web download trigger can use it
			if (!isTauri && exportResult) {
				finalExportedFilePath = exportResult;
			} else if (!isTauri) {
				// Fallback: derive the path from exportData
				finalExportedFilePath = exportData!.finalFilePath;
			}

			if (!isTauri) {
				emitProgress({
					exportId: Number(exportId),
					progress: 100,
					currentState: ExportState.Exported,
					currentTime: duration,
					totalTime: duration
				} as ExportProgress);
			}
		} catch (e: any) {
			stopPolling?.();
			emitProgress({
				exportId: Number(exportId),
				progress: 100,
				currentState: ExportState.Error,
				errorLog: JSON.stringify(e, Object.getOwnPropertyNames(e))
			} as ExportProgress);
			throw e;
		}
	}

	async function finalCleanup() {
		resetWebCaptureCache();
		try {
			if (isTauri) {
				const { remove, BaseDirectory } = await import('@tauri-apps/plugin-fs');
				await remove(await join(ExportService.exportFolder, exportId), {
					baseDir: BaseDirectory.AppData,
					recursive: true
				});
			} else {
				const targetPath = `/tmp/quran_caption_exports/${ExportService.exportFolder}/${exportId}`;
				await invokeBridge('delete_file', { path: targetPath });
			}

			console.log('Temporary images folder removed.');
		} catch (e) {
			console.warn('Could not remove temporary folder:', e);
		}

		// Ferme la fenêtre d'export
		if (isTauri) {
			getCurrentWebviewWindow().close();
		} else {
			// Browser mode: remove hidden iframe workers, or close popup tabs if any.
			if (window.self !== window.top) {
				const frame = window.frameElement;
				if (frame && frame.parentElement) {
					frame.parentElement.removeChild(frame);
				}
			} else {
				window.close();
			}
		}
	}

	async function takeScreenshot(
		fileName: string,
		subfolder: string | null = null,
		options: { refreshOverlay?: boolean } = {}
	) {
		const targetWidth = exportData!.videoDimensions.width;
		const targetHeight = exportData!.videoDimensions.height;

		// Utilisation de DomToImage pour transformer la div en image
		try {
			const finalDataUrl = isTauri
				? await captureOverlayToPng(targetWidth, targetHeight)
				: await captureWebFrameToPng(targetWidth, targetHeight, options.refreshOverlay ?? true);

			// Déterminer le chemin du fichier
			const pathComponents = [ExportService.exportFolder, exportId];
			if (subfolder) pathComponents.push(subfolder);
			pathComponents.push(fileName + '.png');

			if (isTauri) {
				const { writeFile, BaseDirectory } = await import('@tauri-apps/plugin-fs');
				const filePathWithName = await join(...pathComponents);
				const base64Data = finalDataUrl.replace(/^data:image\/png;base64,/, '');
				const binaryString = window.atob(base64Data);
				const bytes = new Uint8Array(binaryString.length);
				for (let i = 0; i < binaryString.length; i++) {
					bytes[i] = binaryString.charCodeAt(i);
				}
				await writeFile(filePathWithName, bytes, { baseDir: BaseDirectory.AppData });
				console.log('Screenshot saved to:', filePathWithName);
			} else {
				const base64Data = finalDataUrl.replace(/^data:image\/png;base64,/, '');
				const targetPath = `/tmp/quran_caption_exports/${pathComponents.join('/')}`;
				await invokeBridge('save_binary_file', { path: targetPath, content: base64Data });
				console.log('Screenshot saved to server temp folder:', targetPath);
			}
		} catch (error: any) {
			console.error('Error while taking screenshot: ', error);
			toast.error('Error while taking screenshot: ' + error.message);
		}
	}

	function loadImageFromSrc(src: string): Promise<HTMLImageElement> {
		return new Promise((resolve, reject) => {
			const image = new Image();
			image.onload = () => resolve(image);
			image.onerror = () => reject(new Error('Could not load image while composing export frame'));
			image.src = src;
		});
	}

	async function captureOverlayToPng(targetWidth: number, targetHeight: number): Promise<string> {
		const overlayNode = document.getElementById('overlay') as HTMLElement | null;
		if (!overlayNode) throw new Error('Export overlay node not found');

		const scaleX = targetWidth / overlayNode.clientWidth;
		const scaleY = targetHeight / overlayNode.clientHeight;
		const scale = Math.min(scaleX, scaleY);

		return await DomToImage.toPng(overlayNode, {
			width: overlayNode.clientWidth * scale,
			height: overlayNode.clientHeight * scale,
			style: {
				transform: 'scale(' + scale + ')',
				transformOrigin: 'top left'
			},
			quality: 1
		});
	}

	async function captureWebFrameToPng(
		targetWidth: number,
		targetHeight: number,
		refreshOverlay: boolean = true
	): Promise<string> {
		const previewNode = document.getElementById('preview') as HTMLElement | null;
		const overlayNode = document.getElementById('overlay') as HTMLElement | null;
		if (!previewNode || !overlayNode) {
			throw new Error('Export preview/overlay node not found');
		}

		if (!webCaptureCanvas || !webCaptureContext) {
			webCaptureCanvas = document.createElement('canvas');
			webCaptureContext = webCaptureCanvas.getContext('2d');
		}
		if (!webCaptureContext) throw new Error('Could not create export canvas context');
		if (webCaptureCanvas.width !== targetWidth || webCaptureCanvas.height !== targetHeight) {
			webCaptureCanvas.width = targetWidth;
			webCaptureCanvas.height = targetHeight;
			cachedOverlayImage = null;
		}
		const context = webCaptureContext;

		// Draw background from current media frame (video preferred, then image), then draw overlay on top.
		context.fillStyle = 'black';
		context.fillRect(0, 0, targetWidth, targetHeight);

		const previewVideo = previewNode.querySelector('video') as HTMLVideoElement | null;
		const previewImage = previewNode.querySelector('img') as HTMLImageElement | null;
		if (previewVideo && previewVideo.videoWidth > 0 && previewVideo.videoHeight > 0) {
			context.drawImage(previewVideo, 0, 0, targetWidth, targetHeight);
		} else if (previewImage && previewImage.complete && previewImage.naturalWidth > 0) {
			context.drawImage(previewImage, 0, 0, targetWidth, targetHeight);
		}

		if (refreshOverlay || !cachedOverlayImage) {
			const overlayDataUrl = await captureOverlayToPng(targetWidth, targetHeight);
			cachedOverlayImage = await loadImageFromSrc(overlayDataUrl);
		}
		if (cachedOverlayImage) {
			context.drawImage(cachedOverlayImage, 0, 0, targetWidth, targetHeight);
		}

		return webCaptureCanvas.toDataURL('image/png');
	}

	/**
	 * Duplique un screenshot existant vers un nouveau fichier
	 * @param sourceFileName Le nom du fichier source (sans extension)
	 * @param targetFileName Le nom du fichier cible (sans extension)
	 * @param subfolder Le sous-dossier où se trouvent les fichiers (optionnel)
	 */
	async function duplicateScreenshot(
		sourceFileName: string | number,
		targetFileName: number,
		subfolder: string | null = null
	) {
		// Construire les chemins source et cible
		const sourcePathComponents = [ExportService.exportFolder, exportId];
		const targetPathComponents = [ExportService.exportFolder, exportId];

		if (subfolder) {
			if (!sourceFileName.toString().includes('blank')) sourcePathComponents.push(subfolder);
			targetPathComponents.push(subfolder);
		}

		sourcePathComponents.push(sourceFileName + '.png');
		targetPathComponents.push(targetFileName + '.png');

		if (isTauri) {
			const { exists, readFile, writeFile, BaseDirectory } = await import('@tauri-apps/plugin-fs');
			const sourceFilePathWithName = await join(...sourcePathComponents);
			const targetFilePathWithName = await join(...targetPathComponents);
			if (!(await exists(sourceFilePathWithName, { baseDir: BaseDirectory.AppData }))) return;
			const data = await readFile(sourceFilePathWithName, { baseDir: BaseDirectory.AppData });
			await writeFile(targetFilePathWithName, data, { baseDir: BaseDirectory.AppData });
			console.log('Duplicate screenshot saved to:', targetFilePathWithName);
		} else {
			const sourcePath = `/tmp/quran_caption_exports/${sourcePathComponents.join('/')}`;
			const targetPath = `/tmp/quran_caption_exports/${targetPathComponents.join('/')}`;
			const response = await invokeBridge<{ exists: boolean }>('check_file_exists', { path: sourcePath });
			if (!response.exists) return;
			await invokeBridge('copy_file', { source: sourcePath, target: targetPath });
			console.log('Duplicate screenshot saved to server temp folder:', targetPath);
		}
	}

	/**
	 * Supprime toutes les images blanks (blank_xxx.png) du dossier spécifié
	 * @param subfolder Le sous-dossier où supprimer les images blanks (optionnel)
	 */
	async function deleteBlankImages() {
		try {
			// Construire le chemin du dossier
			const pathComponents = [ExportService.exportFolder, exportId];

			// Parcourir tous les fichiers pour trouver les images blank_
			// On utilise une approche simple en testant les numéros de sourate de 1 à 114
			for (let surahNum = 1; surahNum <= 114; surahNum++) {
				const blankFileName = `blank_${surahNum}.png`;

				if (isTauri) {
					const { exists, remove, BaseDirectory } = await import('@tauri-apps/plugin-fs');
					const blankFilePath = await join(...pathComponents, blankFileName);
					if (await exists(blankFilePath, { baseDir: BaseDirectory.AppData })) {
						await remove(blankFilePath, { baseDir: BaseDirectory.AppData });
						console.log(`Deleted blank image: ${blankFileName}`);
					}
				} else {
					const targetPath = `/tmp/quran_caption_exports/${pathComponents.join('/')}/${blankFileName}`;
					const response = await invokeBridge<{ exists: boolean }>('check_file_exists', { path: targetPath });
					if (response.exists) {
						await invokeBridge('delete_file', { path: targetPath });
						console.log(`Deleted blank image from server: ${blankFileName}`);
					}
				}
			}
		} catch (error) {
			console.warn('Error deleting blank images:', error);
		}
	}

	function calculateChunksWithFadeOut(exportStart: number, exportEnd: number) {
		const fadeDuration = Math.round(
			globalState.getStyle('global', 'fade-duration')!.value as number
		);

		// Collecter tous les moments de fin de fade-out
		const fadeOutEndTimes: number[] = [];

		// --- Sous-titres ---
		for (const clip of globalState.getSubtitleTrack.clips) {
			// @ts-ignore
			const { startTime, endTime } = clip as any;
			if (startTime == null || endTime == null) continue;
			if (endTime < exportStart || startTime > exportEnd) continue;

			if (!(clip instanceof SilenceClip)) {
				// Fin de fade-out = endTime (moment où le fade-out se termine)
				fadeOutEndTimes.push(endTime);
			}
		}

		// --- Custom Texts ---
		for (const ctClip of globalState.getCustomClipTrack?.clips || []) {
			// @ts-ignore
			const category = ctClip.category;
			if (!category) continue;
			const alwaysShow = (category.getStyle('always-show')?.value as number) || 0;
			const startTime = category.getStyle('time-appearance')?.value as number;
			const endTime = category.getStyle('time-disappearance')?.value as number;
			if (startTime == null || endTime == null) continue;
			if (endTime < exportStart || startTime > exportEnd) continue;

			if (!alwaysShow) {
				// Fin de fade-out = endTime
				fadeOutEndTimes.push(endTime);
			}
		}

		// Trier les fins de fade-out et enlever les doublons
		const sortedFadeOutEnds = Array.from(new Set(fadeOutEndTimes))
			.filter((time) => time >= exportStart && time <= exportEnd)
			.sort((a, b) => a - b);

		console.log('Fins de fade-out détectées:', sortedFadeOutEnds);

		// Calculer les chunks
		const chunks: Array<{ start: number; end: number }> = [];
		let currentStart = exportStart;

		while (currentStart < exportEnd) {
			// Calculer la fin idéale du chunk (currentStart + 10 minutes)
			const idealChunkEnd = currentStart + CHUNK_DURATION;

			if (idealChunkEnd >= exportEnd) {
				// Le chunk final
				chunks.push({ start: currentStart, end: exportEnd });
				break;
			}

			// Trouver la prochaine fin de fade-out après idealChunkEnd
			const nextFadeOutEnd = sortedFadeOutEnds.find((time) => time >= idealChunkEnd);

			if (nextFadeOutEnd && nextFadeOutEnd <= exportEnd) {
				// S'arrêter à cette fin de fade-out
				chunks.push({ start: currentStart, end: nextFadeOutEnd });
				currentStart = nextFadeOutEnd;
			} else {
				// Pas de fade-out trouvé, s'arrêter à la fin idéale ou à la fin totale
				const chunkEnd = Math.min(idealChunkEnd, exportEnd);
				chunks.push({ start: currentStart, end: chunkEnd });
				currentStart = chunkEnd;
			}
		}

		return { chunks, fadeOutEndTimes: sortedFadeOutEnds };
	}

	/**
	 * Attendre un peu plus longtemps si le timing est très espacé du précédent (sous-titre long)
	 * @param timing
	 * @param i
	 * @param uniqueSorted
	 */
	async function wait(timing: number) {
		// globalState.updateVideoPreviewUI();
		console.log(`Waiting for frame at ${timing}ms...`);

		// Attend que l'élément `subtitles-container` est une opacité de 1 (visible) (car il est caché pendant que max-height s'applique)
		let subtitlesContainer: HTMLElement;
		subtitlesContainer = document.getElementById('subtitles-container') as HTMLElement;

		if (!subtitlesContainer) {
			await new Promise((resolve) => setTimeout(resolve, 200));
			return;
		}

		const startTime = Date.now();
		const timeout = 1000; // 1000ms maximum timeout to avoid infinite hang

			do {
				if (Date.now() - startTime > timeout) {
					console.warn(`Timeout waiting for subtitles-container at ${timing}ms, proceeding anyway.`);
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
			} while (subtitlesContainer.style.opacity !== '1');

			if (!isTauri) {
				await waitForVideoFrameAtTiming(timing);
			}
		}

		async function waitForVideoFrameAtTiming(timing: number) {
			const previewVideo = document.querySelector('#preview video') as HTMLVideoElement | null;
			if (!previewVideo) return;

			const currentVideoClip = globalState.getVideoTrack.getCurrentClip();
			if (!currentVideoClip) return;

			const expectedVideoTime = Math.max(0, (timing - currentVideoClip.startTime) / 1000);
			const timeout = 1200;
			const start = Date.now();

			do {
				const delta = Math.abs((previewVideo.currentTime || 0) - expectedVideoTime);
				if (!previewVideo.seeking && previewVideo.readyState >= 2 && delta < 0.2) {
					await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
					return;
				}

				if (Date.now() - start > timeout) {
					console.warn(`Timeout waiting for video frame at ${timing}ms, proceeding anyway.`);
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, 16));
			} while (true);
		}
	</script>

{#if globalState.currentProject}
	<div class="absolute inset-0 w-screen h-screen">
		<VideoPreview bind:this={videoPreview} showControls={false} />
		<div class="hidden">
			<Timeline />
		</div>

		<!-- affiche le current timing -->
		<!-- <div
			id="export-timing-indicator"
			class="absolute top-2 left-1/2 -translate-x-1/2 bg-black bg-opacity-50 text-white px-3 py-1 rounded-md text-sm select-none z-[99999]"
		>
			{globalState.getTimelineState.cursorPosition}
		</div> -->
	</div>
{/if}
