import { ProjectTranslation } from '$lib/classes/ProjectTranslation.svelte';
import { Quran } from '$lib/classes/Quran';
import RecitersManager from '$lib/classes/Reciter';
import Settings from '$lib/classes/Settings.svelte';
import ModalManager from '$lib/components/modals/ModalManager';
import ExportService from '$lib/services/ExportService';
import QPCFontProvider from '$lib/services/FontProvider';

import { AnalyticsService } from '$lib/services/AnalyticsService';
import { browser } from '$app/environment';

export const prerender = true;
export const ssr = false;

// Initialize PostHog on the client
export const load = async () => {
	AnalyticsService.init();
};

// Load le Qur'an au démarrage de l'application
if (browser) {
	Quran.load();
}

// Load les réciteurs au démarrage de l'application
if (browser) {
	RecitersManager.loadReciters();
}

// Load la police d'écriture du Mushaf
if (browser) {
	QPCFontProvider.loadQPC2Data();
}

// Charge les exports
if (browser) {
	ExportService.loadExports();
}

// Charge les paramètres utilisateur
if (browser) {
	Settings.load();
}

// Charge les traductions si pas déjà fait
if (browser) {
	ProjectTranslation.loadAvailableTranslations();
}

// main.ts ou entrypoint
if (browser) {
	window.addEventListener('error', (event) => {
		event.preventDefault();
		showErrorDialog(event.error);
	});

	window.addEventListener('unhandledrejection', (event) => {
		console.error(event);
		// event.preventDefault();
		// showErrorDialog(event.reason as Error);
	});
}

function showErrorDialog(error: Error) {
	console.error(error);

	ModalManager.errorModal(
		'An unexpected error occurred',
		'Sorry — an error occurred while processing your request. It has been reported automatically. Please consider posting details about what you were doing on the Quran Caption Discord server to help me investigate! :)',
		JSON.stringify(error, Object.getOwnPropertyNames(error), 2)
	);

	if (import.meta.env.PROD) {
		AnalyticsService.trackError(error);
	}
}
