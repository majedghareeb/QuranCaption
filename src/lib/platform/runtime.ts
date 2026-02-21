import { browser } from '$app/environment';

declare global {
	interface Window {
		__TAURI__?: unknown;
		__TAURI_INTERNALS__?: unknown;
	}
}

function hasTauriInvoke(): boolean {
	if (!browser || typeof window === 'undefined') return false;

	// Safely access without assuming the object exists and casting it
	const internals = (window as any)?.__TAURI_INTERNALS__;
	if (internals && typeof internals.invoke === 'function') return true;

	const tauri = (window as any)?.__TAURI__;
	if (tauri && tauri.core && typeof tauri.core.invoke === 'function') return true;
	if (tauri && typeof tauri.invoke === 'function') return true;

	return false;
}

export const isTauri = hasTauriInvoke();

export const isWeb = browser && !isTauri;

export async function openExternalUrl(url: string): Promise<void> {
	if (isTauri) {
		try {
			const { openUrl } = await import('@tauri-apps/plugin-opener');
			await openUrl(url);
			return;
		} catch {
			// Fall back to regular browser open if plugin-opener is unavailable.
		}
	}

	window.open(url, '_blank', 'noopener,noreferrer');
}
