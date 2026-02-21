<script lang="ts">
	import { globalState } from '$lib/runes/main.svelte';
	import { isTauri } from '$lib/platform/runtime';
	import { onMount } from 'svelte';
	import ExportService from '$lib/services/ExportService';
	import Settings from '$lib/classes/Settings.svelte';

	let {
		description = 'Choose where your exported files will be saved.'
	}: { description?: string } = $props();

	let currentExportFolder = $state('');

	onMount(async () => {
		currentExportFolder = await ExportService.getExportFolder();
	});

	async function changeExportFolder() {
		if (!isTauri) return; // handled by the web UI branch below

		const { open } = await import('@tauri-apps/plugin-dialog');

		const selected = await open({
			directory: true,
			multiple: false,
			defaultPath: currentExportFolder
		});

		if (selected) {
			globalState.settings!.persistentUiState.videoExportFolder = selected as string;
			currentExportFolder = selected as string;
			await Settings.save();
		}
	}

	async function resetExportFolder() {
		globalState.settings!.persistentUiState.videoExportFolder = '';
		currentExportFolder = await ExportService.getExportFolder();
		await Settings.save();
	}
</script>

{#if description}
	<p class="text-thirdly text-sm mb-4">{description}</p>
{/if}

{#if isTauri}
	<!-- Desktop: full folder picker -->
	<div class="flex flex-col gap-2">
		<div class="flex items-center gap-2">
			<input
				type="text"
				readonly
				class="flex-1 bg-secondary border border-color rounded p-2 text-sm text-secondary truncate"
				title={currentExportFolder}
				bind:value={currentExportFolder}
			/>
			<button class="btn-accent px-3 py-2 text-sm cursor-pointer" onclick={changeExportFolder}>
				Browse
			</button>
		</div>
		{#if globalState.settings?.persistentUiState.videoExportFolder}
			<button
				class="text-accent-primary text-xs self-start cursor-pointer ml-auto opacity-50 hover:underline underline-offset-2"
				onclick={resetExportFolder}
			>
				Reset to default location
			</button>
		{/if}
	</div>
{:else}
	<!-- Web: no native folder picker — files download automatically -->
	<div class="flex items-start gap-2 rounded-lg bg-blue-500/10 border border-blue-400/30 px-3 py-2.5 text-sm">
		<span class="material-icons text-blue-400 text-base mt-0.5 shrink-0">download</span>
		<p class="text-blue-200 leading-snug">
			Exported videos will be <strong>automatically downloaded</strong> to your browser's default
			<strong>Downloads</strong> folder when the export completes.
		</p>
	</div>
{/if}
