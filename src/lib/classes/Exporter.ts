import { globalState } from '$lib/runes/main.svelte';
import { PredefinedSubtitleClip, SubtitleClip } from './Clip.svelte';
import SubtitleFileContentGenerator from './misc/SubtitleFileContentGenerator';
import { Quran } from './Quran';
import { Utilities } from './misc/Utilities';
import ExportService from '$lib/services/ExportService';
import { AnalyticsService } from '$lib/services/AnalyticsService';
import ExportFileService from '$lib/services/ExportFileService';
import { isTauri, isWeb } from '$lib/platform/runtime';

export default class Exporter {
	private static createWebExportWorker(exportId: string) {
		const workerId = `qc-export-worker-${exportId}`;
		const existingWorker = document.getElementById(workerId);
		if (existingWorker) {
			existingWorker.remove();
		}

		const workerFrame = document.createElement('iframe');
		workerFrame.id = workerId;
		workerFrame.src = '/exporter?' + new URLSearchParams({ id: exportId });
		workerFrame.title = `export-worker-${exportId}`;
		workerFrame.tabIndex = -1;
		workerFrame.setAttribute('aria-hidden', 'true');
		workerFrame.style.position = 'fixed';
		workerFrame.style.width = '1px';
		workerFrame.style.height = '1px';
		workerFrame.style.opacity = '0';
		workerFrame.style.pointerEvents = 'none';
		workerFrame.style.left = '-10000px';
		workerFrame.style.top = '-10000px';
		workerFrame.style.border = '0';
		document.body.appendChild(workerFrame);

		let timeoutId: number | null = null;
		let channel: BroadcastChannel | null = null;

		const cleanup = () => {
			if (timeoutId !== null) {
				clearTimeout(timeoutId);
				timeoutId = null;
			}
			if (channel) {
				channel.close();
				channel = null;
			}
			const element = document.getElementById(workerId);
			if (element) {
				element.remove();
			}
		};

		try {
			channel = new BroadcastChannel('export-progress-channel');
			channel.onmessage = (event) => {
				if (!event?.data || event.data.type !== 'export-progress-main') return;
				const payload = event.data.payload as { exportId?: number; currentState?: string };
				if (Number(payload?.exportId) !== Number(exportId)) return;
				const state = String(payload?.currentState || '');
				if (state === 'Exported' || state === 'Error' || state === 'Canceled') {
					cleanup();
				}
			};
		} catch (error) {
			console.warn('Unable to create export progress channel for worker cleanup:', error);
		}

		// Safety net: avoid stale worker frames in case progress channel events are missed.
		timeoutId = window.setTimeout(cleanup, 6 * 60 * 60 * 1000);
	}

	/**
	 * Exporte le projet sous forme de sous-titres
	 */
	static async exportSubtitles() {
		const es = globalState.getExportState;

		const settings = {
			format: es.subtitleFormat,
			includedTargets: Object.entries(es.includedTarget)
				.filter(([, included]) => included)
				.map(([target]) => target),
			exportVerseNumbers: es.exportVerseNumbers
		};

		const subtitles: {
			startTimeMs: number;
			endTimeMs: number;
			text: string;
		}[] = [];

		for (const subtitle of globalState.getSubtitleTrack.clips) {
			// Skip les clips silencieux ou sans texte
			if (!(subtitle instanceof SubtitleClip || subtitle instanceof PredefinedSubtitleClip))
				continue;

			const startTime = subtitle.startTime;
			const endTime = subtitle.endTime;

			let text = '';

			for (const target of settings.includedTargets) {
				if (target === 'arabic') {
					text += subtitle.getText();
				} else {
					if (subtitle instanceof SubtitleClip)
						text += subtitle.getTranslation(target).getText(target, subtitle);
					else if (subtitle instanceof PredefinedSubtitleClip)
						text += subtitle.getTranslation(target).getText(); // Pas de numéro de verset, donc getText() suffit
				}

				text += '\n';
			}

			subtitles.push({
				startTimeMs: startTime,
				endTimeMs: endTime,
				text: text.trim()
			});
		}

		const fileContent = SubtitleFileContentGenerator.generateSubtitleFile(
			subtitles,
			settings.format
		);

		AnalyticsService.trackSubtitlesExport(
			settings.format,
			settings.includedTargets,
			settings.exportVerseNumbers,
			subtitles.length
		);

		const projectName = ExportFileService.getProjectNameForFile();
		const fileName = `qurancaption_subtitles_${projectName}.${settings.format.toLowerCase()}`;
		await ExportFileService.saveTextFile(fileName, fileContent, 'Subtitles');
	}
	static async exportProjectData() {
		const projectData = globalState.currentProject;

		if (!projectData) {
			console.error('No project data available for export.');
			return;
		}

		const json = JSON.stringify(projectData, null, 2);
		const projectName = ExportFileService.getProjectNameForFile();
		const fileName = `qurancaption_project_${projectName}.json`;
		await ExportFileService.saveTextFile(fileName, json, 'Project data');
	}
	static async exportYtbChapters() {
		const choice = globalState.getExportState.ytbChaptersChoice;
		const subtitlesClips: SubtitleClip[] = globalState.getSubtitleClips;
		const exportStart = globalState.getExportState.videoStartTime || 0;
		const exportEnd = globalState.getExportState.videoEndTime || 0;
		const hasEndBound = exportEnd > exportStart;

		const clipWithinExportRange = (clip: SubtitleClip) => {
			if (clip.endTime <= exportStart) return false;
			if (hasEndBound && clip.startTime >= exportEnd) return false;
			return true;
		};

		const normalizeTime = (timeMs: number) => Math.max(0, timeMs - exportStart);

		if (!subtitlesClips || subtitlesClips.length === 0) {
			console.error('No subtitle clips available for export.');
			return;
		}

		const chapters: { time: string; title: string }[] = [];

		if (choice === 'Each Surah') {
			// Groupe par sourate
			let lastSurahAdded = -1;

			for (const clip of subtitlesClips) {
				if (!(clip instanceof SubtitleClip)) continue;
				if (!clipWithinExportRange(clip)) continue;

				if (clip.surah !== lastSurahAdded) {
					lastSurahAdded = clip.surah;
					const timeFormatted = Exporter.formatTimeForYouTube(normalizeTime(clip.startTime));
					const surahName = Quran.surahs[clip.surah - 1]?.name || `Surah ${clip.surah}`;
					chapters.push({
						time: timeFormatted,
						title: `Surah ${surahName}`
					});
				}
			}
		} else if (choice === 'Each Verse') {
			// Groupe par verset
			let lastSurahVerse = '';

			for (const clip of subtitlesClips) {
				if (!(clip instanceof SubtitleClip)) continue;
				if (!clipWithinExportRange(clip)) continue;

				const currentSurahVerse = `${clip.surah}:${clip.verse}`;
				if (currentSurahVerse !== lastSurahVerse) {
					lastSurahVerse = currentSurahVerse;
					const timeFormatted = Exporter.formatTimeForYouTube(normalizeTime(clip.startTime));
					chapters.push({
						time: timeFormatted,
						title: `Surah ${clip.surah}, Verse ${clip.verse}`
					});
				}
			}
		}

		// S'assurer que le premier timestamp est 0:00 pour la compatibilité YouTube
		if (chapters.length > 0 && chapters[0].time !== '0:00') {
			chapters[0].time = '0:00';
		}

		// Génère le contenu du fichier
		let fileContent = 'YouTube Chapters:\n\n';
		for (const chapter of chapters) {
			fileContent += `${chapter.time} ${chapter.title}\n`;
		}

		AnalyticsService.trackYtbChaptersExport(choice, chapters.length, exportStart, exportEnd);

		const projectName = ExportFileService.getProjectNameForFile();
		const fileName = `qurancaption_chapters_${projectName}.txt`;
		await ExportFileService.saveTextFile(fileName, fileContent, 'YouTube chapters');
	}
	/**
	 * Convertit le temps en millisecondes au format YouTube (MM:SS ou HH:MM:SS)
	 */
	private static formatTimeForYouTube(timeMs: number): string {
		const totalSeconds = Math.floor(timeMs / 1000);
		const hours = Math.floor(totalSeconds / 3600);
		const minutes = Math.floor((totalSeconds % 3600) / 60);
		const seconds = totalSeconds % 60;

		if (hours > 0) {
			return `${hours}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
		} else {
			return `${minutes}:${seconds.toString().padStart(2, '0')}`;
		}
	}

	/**
	 * Exporte le projet sous forme de vidéo.
	 */
	static async exportVideo() {
		// Génère un ID d'export unique.
		const exportId = Utilities.randomId().toString();

		// Fait une copie du projet à l'état actuelle
		const project = globalState.currentProject!.clone();
		project.detail.id = Number(exportId); // L'ID du projet est l'ID d'export

		// Créer le fichier du projet dans le dossier Export afin que l'Exporter le récupère
		await ExportService.saveProject(project);

		// Ajoute à la liste des exports en cours
		await ExportService.addExport(project);

		// Ouvre le popup de monitor d'export
		globalState.uiState.showExportMonitor = true;

		// Set-up l'écouteur d'évènement pour suivre
		// le progrès des projets en cours d'exportation
		ExportService.setupListener();

		if (isWeb) {
			// Launch a hidden iframe worker instead of opening a visible export tab.
			Exporter.createWebExportWorker(exportId);
			return;
		}

		if (isTauri) {
			const { WebviewWindow } = await import('@tauri-apps/api/webviewWindow');
			const { LogicalPosition } = await import('@tauri-apps/api/dpi');
			const { BaseDirectory, join } = await import('@tauri-apps/api/path');
			const { remove } = await import('@tauri-apps/plugin-fs');

			// Créer une fenêtre Tauri avec la bonne taille
			const w = new WebviewWindow(exportId, {
				center: false,
				decorations: false,
				visible: true,
				focus: false,
				skipTaskbar: true,
				preventOverflow: false,
				x: -10000,
				y: -10000,
				backgroundThrottling: 'disabled' as any,
				alwaysOnTop: false,
				alwaysOnBottom: true,
				title: 'QC - ' + exportId,
				url: '/exporter?' + new URLSearchParams({ id: exportId }) // Met en paramètre l'ID de l'export pour que l'exportateur puisse le récupérer
			});

			w.once('tauri://created', async () => {
				try {
					await w.setPosition(new LogicalPosition(-10000, -10000));
				} catch (error) {
					console.warn('Unable to move export window off-screen:', error);
				}
			});

			// listen  to close
			w.listen('tauri://close-requested', async (e) => {
				try {
					// Supprime le dossier temporaire des images
					await remove(await join(ExportService.exportFolder, exportId), {
						baseDir: BaseDirectory.AppData,
						recursive: true
					});
				} catch (error) {
					console.error('Error removing temporary images folder:', error);
				} finally {
					// ferme la fenêtre
					await w.destroy();
				}
			});
		}
	}
}
