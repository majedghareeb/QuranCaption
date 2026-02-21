import { isTauri } from '$lib/platform/runtime';

export function toMediaSrc(filePath: string): string {
	if (!filePath) return '';
	if (isTauri) {
		const convert = (window as any)?.__TAURI_INTERNALS__?.convertFileSrc;
		return typeof convert === 'function' ? convert(filePath) : filePath;
	}
	return `/api/files/stream?path=${encodeURIComponent(filePath)}`;
}
