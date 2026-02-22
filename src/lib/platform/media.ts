import { isTauri } from '$lib/platform/runtime';

function decodeURIComponentSafe(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function extractLocalPathFromStreamUrl(input: string): string | null {
	if (!input) return null;
	try {
		const url = input.startsWith('http://') || input.startsWith('https://')
			? new URL(input)
			: new URL(input, 'http://localhost');
		if (url.pathname !== '/api/files/stream') return null;
		const rawPath = url.searchParams.get('path');
		if (!rawPath) return null;
		return decodeURIComponentSafe(rawPath);
	} catch {
		return null;
	}
}

function normalizeFileUrlToPath(fileUrl: string): string {
	try {
		const url = new URL(fileUrl);
		const decodedPath = decodeURIComponentSafe(url.pathname || '');
		// Windows style paths in file:// URLs are usually /C:/...
		if (/^\/[a-zA-Z]:\//.test(decodedPath)) {
			return decodedPath.slice(1);
		}
		return decodedPath || fileUrl;
	} catch {
		return fileUrl;
	}
}

export function toMediaSrc(filePath: string): string {
	if (!filePath) return '';
	if (isTauri) {
		const convert = (window as any)?.__TAURI_INTERNALS__?.convertFileSrc;
		return typeof convert === 'function' ? convert(filePath) : filePath;
	}

	const trimmed = String(filePath).trim();
	if (!trimmed) return '';

	if (trimmed.startsWith('blob:') || trimmed.startsWith('data:')) {
		return trimmed;
	}

	const extractedFromStream = extractLocalPathFromStreamUrl(trimmed);
	if (extractedFromStream) {
		return `/api/files/stream?path=${encodeURIComponent(extractedFromStream)}`;
	}

	if (trimmed.startsWith('file://')) {
		const normalizedPath = normalizeFileUrlToPath(trimmed);
		return `/api/files/stream?path=${encodeURIComponent(normalizedPath)}`;
	}

	if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
		return trimmed;
	}

	const maybeDecoded = decodeURIComponentSafe(trimmed);
	return `/api/files/stream?path=${encodeURIComponent(maybeDecoded)}`;
}
