<script lang="ts">
	import { globalState } from '$lib/runes/main.svelte';
	import { mount, onDestroy, onMount } from 'svelte';
	import AssetViewer from './AssetViewer.svelte';
	import DropOverlay from './DropOverlay.svelte';
	import Section from '$lib/components/projectEditor/Section.svelte';
	import { FileUploader } from '$lib/services/FileUploader';
	import { isTauri } from '$lib/platform/runtime';

	let unlisten: () => void;
	let dropZone: HTMLDivElement;

	onMount(async () => {
		if (!isTauri) return;

		try {
			// This module can only be imported within Tauri contexts
			const { getCurrentWebview } = await import('@tauri-apps/api/webview');
			unlisten = await getCurrentWebview().onDragDropEvent((event) => {
				if (event.payload.type === 'over') {
					if (!globalState.currentProject!.projectEditorState.showDropScreen)
						globalState.currentProject!.projectEditorState.showDropScreen = true;
				} else if (event.payload.type === 'drop') {
					if (globalState.currentProject!.projectEditorState.showDropScreen) {
						globalState.currentProject!.projectEditorState.showDropScreen = false;
						// Ajoute le(s) fichier(s) au projet
						for (const file of event.payload.paths) {
							globalState.currentProject?.content.addAsset(file);
						}
					}
				} else {
					if (globalState.currentProject!.projectEditorState.showDropScreen)
						globalState.currentProject!.projectEditorState.showDropScreen = false;
				}
			});
		} catch (err) {
			console.warn('Failed to bind drag and drop listener', err);
		}
	});

	$effect(() => {
		if (globalState.currentProject!.projectEditorState.showDropScreen) {
			const container = document.createElement('div');
			container.id = 'drop-overlay-container';
			document.body.appendChild(container);

			// Monter le composant Svelte 5
			const input = mount(DropOverlay, {
				target: container
			});

			return () => {
				container.remove();
			};
		}
	});

	onDestroy(() => {
		if (unlisten) unlisten();
	});

	async function addAssetButtonClick() {
		try {
			const files = await FileUploader.selectAndUploadAssets(true);
			if (!files || files.length === 0) return;

			for (let i = 0; i < files.length; i++) {
				const element = files[i];
				globalState.currentProject?.content.addAsset(element);
			}
		} catch (error) {
			console.error('Error picking/uploading files', error);
		}
	}
</script>

<Section icon="folder_open" name="Project Assets">
	<div bind:this={dropZone}>
		<button
			class="btn-accent w-full flex items-center justify-center py-2 px-3 rounded-md text-sm mt-2 cursor-pointer transition-colors duration-200"
			type="button"
			onclick={addAssetButtonClick}
		>
			<span class="material-icons mr-2 text-base">add_circle_outline</span>Add Asset
		</button>

		<div class="flex flex-col gap-2 mt-2">
			{#each globalState.currentProject!.content.assets as asset, i}
				<AssetViewer bind:asset={globalState.currentProject!.content.assets[i]} />
			{/each}
		</div>

		<div class="text-center text-xs text-gray-500 pt-2 mt-2">Drag and drop files here</div>
	</div>
</Section>
