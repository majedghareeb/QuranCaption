import { isTauri } from '$lib/platform/runtime';

type CommandArgs = Record<string, unknown> | undefined;

async function postJson<T>(path: string, body: unknown): Promise<T> {
	const response = await fetch(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(body ?? {})
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(text || `Request failed: ${response.status}`);
	}

	return (await response.json()) as T;
}

async function invokeWeb<T>(command: string, args?: CommandArgs): Promise<T> {
	switch (command) {
		case 'get_duration':
			return await postJson<T>('/api/media/duration', args);
		case 'get_video_dimensions':
			return await postJson<T>('/api/media/video-dimensions', args);
		case 'get_audio_waveform':
			return await postJson<T>('/api/media/waveform', args);
		case 'cut_audio':
			return await postJson<T>('/api/media/cut-audio', args);
		case 'cut_video':
			return await postJson<T>('/api/media/cut-video', args);
		case 'concat_audio':
			return await postJson<T>('/api/media/concat-audio', args);
		case 'convert_audio_to_cbr':
			return await postJson<T>('/api/media/convert-audio-cbr', args);
		case 'get_system_fonts':
			return await postJson<T>('/api/media/system-fonts', args);
		case 'open_explorer_with_file_selected':
			return await postJson<T>('/api/media/open-file-location', args);
		case 'save_file':
			return await postJson<T>('/api/files/save-text', args);
		case 'save_binary_file':
			return await postJson<T>('/api/files/save-binary', args);
		case 'download_file':
			return await postJson<T>('/api/files/download', args);
		case 'delete_file':
			return await postJson<T>('/api/files/delete', args);
		case 'copy_file':
			return await postJson<T>('/api/files/copy', args);
		case 'check_file_exists': {
			// It's a GET request
			const path = encodeURIComponent((args?.path as string) || '');
			const response = await fetch(`/api/files/exists?path=${path}`);
			if (!response.ok) return { exists: false } as T;
			return (await response.json()) as T;
		}
		case 'download_from_youtube':
			return await postJson<T>('/api/downloads/youtube', args);
		case 'segment_quran_audio':
			return await postJson<T>('/api/segmentation/cloud', args);
		case 'segment_quran_audio_local':
			return await postJson<T>('/api/segmentation/local-legacy', args);
		case 'segment_quran_audio_local_multi':
			return await postJson<T>('/api/segmentation/local-multi', args);
		case 'check_local_segmentation_ready':
			return await postJson<T>('/api/segmentation/check-local', args);
		case 'install_local_segmentation_deps':
			return await postJson<T>('/api/segmentation/install-local', args);
		case 'export_video':
			return await postJson<T>('/api/export/video', args);
		case 'concat_videos':
			return await postJson<T>('/api/export/concat-videos', args);
		case 'cancel_export':
			return await postJson<T>('/api/export/cancel', args);
		default:
			throw new Error(`Web bridge command not implemented: ${command}`);
	}
}

export async function invokeBridge<T>(command: string, args?: CommandArgs): Promise<T> {
	if (isTauri) {
		const { invoke } = await import('@tauri-apps/api/core');
		return (await invoke(command, args)) as T;
	}

	return await invokeWeb<T>(command, args);
}
