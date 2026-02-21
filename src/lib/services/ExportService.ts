import type { Project } from '$lib/classes/Project';
import { VerseRange } from '$lib/classes/VerseRange.svelte';
import { globalState } from '$lib/runes/main.svelte';
import Exportation, { ExportState } from '$lib/classes/Exportation.svelte';
import { ProjectService } from './ProjectService';
import { AnalyticsService } from './AnalyticsService';
import { isTauri } from '$lib/platform/runtime';

export default class ExportService {
	static exportFolder: string = 'exports/';
	private static webExportsKey = 'qc.exports.v1';

	constructor() {}

	/**
	 * Charge un projet (utiliser par la fenêtre d'export)
	 * @param exportId L'ID d'exportation (qui est aussi l'ID du projet)
	 * @returns Le projet
	 */
	static async loadProject(exportId: number): Promise<Project> {
		return await ProjectService.load(exportId, false, this.exportFolder, 'qc.export.project.');
	}

	/**
	 * Enregistre un projet dans le dossier export. Le nom du fichier
	 * est l'id du projet (soit l'idée de l'export)
	 * @param project Le projet à exporter
	 */
	static async saveProject(project: Project) {
		if (!isTauri) {
			localStorage.setItem(
				`qc.export.project.${project.detail.id}`,
				JSON.stringify(project.toJSON(), null, 2)
			);
			return;
		}

		const folder: string = await ProjectService.ensureFolder(this.exportFolder);
		const { join } = await import('@tauri-apps/api/path');
		const { writeTextFile } = await import('@tauri-apps/plugin-fs');

		// Enregistre le projet dans le dossier d'export
		await writeTextFile(
			await join(folder, project.detail.id.toString() + '.json'),
			JSON.stringify(project.toJSON(), null, 2)
		);
	}

	/**
	 * Retourne le chemin du dossier d'export.
	 * @returns Le chemin du dossier d'export
	 */
	static async getExportFolder(): Promise<string> {
		if (!isTauri) {
			return 'downloads';
		}

		if (globalState.settings?.persistentUiState.videoExportFolder) {
			return globalState.settings.persistentUiState.videoExportFolder;
		}

		const { appDataDir, join } = await import('@tauri-apps/api/path');
		return join(await appDataDir(), this.exportFolder);
	}

	/**
	 * Ajoute un projet à la liste des exports en cours.
	 * @param project Le projet à ajouter
	 */
	static async addExport(project: Project, mode: 'recording' | 'stable' = 'stable') {
		// Ajoute le projet à la liste des exports en cours

		const fileName = project.detail.generateExportFileName() + '.mp4';
        
        let filePath = fileName;
        if (isTauri) {
            const { join } = await import('@tauri-apps/api/path');
		    filePath = await join(await this.getExportFolder(), fileName);
        } else {
            // Web: use a known absolute path on the server so ffmpeg writes to a predictable location
            filePath = `/tmp/quran_caption_exports/${this.exportFolder}${project.detail.id}/${fileName}`;
        }

		filePath = await this.checkIfFilePathTooLong(filePath);

		console.log('Final export file path:', filePath);

		globalState.exportations.unshift(
			new Exportation(
				project.detail.id,
				fileName,
				filePath,
				globalState.getStyle('global', 'video-dimension').value,
				project.projectEditorState.export.videoStartTime,
				project.projectEditorState.export.videoEndTime,
				VerseRange.getVerseRange(
					project.projectEditorState.export.videoStartTime,
					project.projectEditorState.export.videoEndTime
				).toString(),
				mode === 'recording' ? ExportState.WaitingForRecord : ExportState.CapturingFrames,
				project.projectEditorState.export.fps
			)
		);

		// Sauvegarde les exports en cours
		await this.saveExports();
	}

	private static async checkIfFilePathTooLong(filePath: string): Promise<string> {
		// Si le chemin est trop long (> 250 caractères), on met `...` dans le nom du fichier (mais pas dans le chemin)
		if (filePath.length > 250) {
			const pathParts = filePath.split(/[/\\]/);
			const fileName = pathParts.pop()!;
			const dirPath = pathParts.join('/');

			const newFileName = '...' + fileName.slice(-240); // Garde les 240 derniers caractères du nom de fichier
			
            if (isTauri) {
                const { join } = await import('@tauri-apps/api/path');
                filePath = await join(dirPath, newFileName);
            } else {
                filePath = dirPath + '/' + newFileName;
            }
		}

		return filePath;
	}

	/**
	 * Sauvegarde les exports en cours.
	 */
	static async saveExports() {
		if (!isTauri) {
			localStorage.setItem(
				this.webExportsKey,
				JSON.stringify(
					globalState.exportations.map((exp) => exp.toJSON()),
					null,
					2
				)
			);
			return;
		}

		// S'assure que le dossier existe
		const exportsPath = await ProjectService.ensureFolder(this.exportFolder);
		const { appDataDir, join } = await import('@tauri-apps/api/path');
		const { writeTextFile } = await import('@tauri-apps/plugin-fs');

		// Construis le chemin d'accès vers le fichier contenant tout les exports
		const filePath = await join(await appDataDir(), `exports.json`);

		await writeTextFile(
			filePath,
			JSON.stringify(
				globalState.exportations.map((exp) => exp.toJSON()),
				null,
				2
			)
		);
	}

	static async loadExports() {
		if (!isTauri) {
			const json = localStorage.getItem(this.webExportsKey);
			if (!json) {
				globalState.exportations = [];
				return;
			}
			try {
				const data = JSON.parse(json);
				globalState.exportations = data.map((exp: any) => Exportation.fromJSON(exp));
			} catch {
				globalState.exportations = [];
			}
			return;
		}

		const { appDataDir, join } = await import('@tauri-apps/api/path');
		const { exists, readTextFile } = await import('@tauri-apps/plugin-fs');

		const filePath = await join(await appDataDir(), `exports.json`);

		if ((await exists(filePath)) === false) {
			// Aucun export trouvé
			globalState.exportations = [];
			return;
		}

		const json = await readTextFile(filePath);
		const data = JSON.parse(json);
		globalState.exportations = data.map((exp: any) => Exportation.fromJSON(exp));

		// Tout les exports en cours on les mets en canceled
		globalState.exportations.forEach((exp) => {
			if (exp.isOnGoing()) {
				exp.currentState = ExportState.Canceled;
			}
		});
	}

	static async deleteProjectFile(exportIdId: number) {
		if (!isTauri) {
			localStorage.removeItem(`qc.export.project.${exportIdId}`);
			return;
		}

		const { appDataDir, join } = await import('@tauri-apps/api/path');
		const { remove } = await import('@tauri-apps/plugin-fs');

		const exportPath = await join(await appDataDir(), this.exportFolder);

		try {
			// Construis le chemin d'accès vers le projet
			const filePath = await join(exportPath, `${exportIdId}.json`);
			await remove(filePath);
		} catch (e) {}
	}

	static findExportById(id: number) {
		return globalState.exportations.find((exp) => exp.exportId === id);
	}

	static async setupListener() {
		if (!isTauri) {
			try {
				const channel = new BroadcastChannel('export-progress-channel');
				channel.onmessage = (event) => {
					if (event.data && event.data.type === 'export-progress-main') {
						exportProgress({ payload: event.data.payload });
					}
				};
			} catch (e) {
				console.warn('BroadcastChannel not supported', e);
			}
			return;
		}
		// Écoute les événements de progression d'export donné par Rust
        const { listen } = await import('@tauri-apps/api/event');
		listen('export-progress-main', exportProgress);
	}

	static currentlyExportingProjects() {
		return globalState.exportations.filter((exp) => exp.isOnGoing());
	}
}

function exportProgress(event: any): void {
	const data = event.payload as ExportProgress;

	const exportation = globalState.exportations.find((exp) => exp.exportId === data.exportId);
	if (exportation) {
		if (exportation.currentState === ExportState.Canceled) {
			// Si l'exportation a été annulée, on ignore les mises à jour
			return;
		}

		if (
			exportation.currentState !== ExportState.Exported &&
			data.currentState === ExportState.Exported
		) {
			AnalyticsService.trackExport(
				exportation.videoLength / 1000,
				exportation.verseRange,
				exportation.videoDimensions.width + 'x' + exportation.videoDimensions.height,
				exportation.fps
			);
		}
		exportation.percentageProgress = data.progress;
		exportation.currentState = data.currentState;
		exportation.currentTreatedTime = data.currentTime;

		if (data.errorLog) {
			exportation.errorLog = data.errorLog;
			// Telemetry
			AnalyticsService.trackExportError(JSON.stringify(exportation), data.errorLog);
		}
	}

	ExportService.saveExports();
}

export interface ExportProgress {
	exportId: number;
	progress: number;
	currentState: ExportState;
	currentTime: number;
	errorLog?: string;
}
