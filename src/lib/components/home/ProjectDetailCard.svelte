<script lang="ts">
	import { ProjectDetail } from '$lib/classes/ProjectDetail.svelte';
	import { ProjectService } from '$lib/services/ProjectService';
	import ContextMenu, { Item } from 'svelte-contextmenu';
	import { currentMenu } from 'svelte-contextmenu/stores';
	import { globalState } from '$lib/runes/main.svelte';
	import EditableText from '../misc/EditableText.svelte';
	import ModalManager from '../modals/ModalManager';
	import { Status } from '$lib/classes/Status';
	import { slide } from 'svelte/transition';
	import MigrationService from '$lib/services/MigrationService';
	import { discordService } from '$lib/services/DiscordService';
	import { onDestroy } from 'svelte';

	let contextMenu: ContextMenu | undefined = $state(undefined); // Initialize context menu state

	let {
		projectDetail = $bindable(),
		isListView = false,
		showSelection = false,
		isSelected = false,
		onSelectionChange = (_selected: boolean) => {}
	}: {
		projectDetail: ProjectDetail;
		isListView?: boolean;
		showSelection?: boolean;
		isSelected?: boolean;
		onSelectionChange?: (selected: boolean) => void;
	} = $props();

	async function deleteProjectButtonClick(e: MouseEvent) {
		if (e.button !== 0) return; // Only handle left click
		if (
			await ModalManager.confirmModal(
				`Are you sure you want to delete the project "${projectDetail.name}"?`
			)
		) {
			await ProjectService.delete(projectDetail.id); // Supprime le projet
		} else {
			currentMenu.set(null);
		}
	}

	async function openProjectButtonClick() {
		// Ouvre le projet
		globalState.currentProject = await ProjectService.load(projectDetail.id);

		// Migration si besoin
		MigrationService.FromQC313ToQC314();
		MigrationService.FromQC326ToQC327();

		// Discord Rich Presence
		discordService.setEditingState();
	}

	// Gestion du menu de statut
	let showStatusMenu = $state(false);
	const statuses: Status[] = Object.values(Status).filter((v) => v instanceof Status) as Status[];

	async function selectStatus(s: Status) {
		projectDetail.status = s;
		showStatusMenu = false;
		await ProjectService.saveDetail(projectDetail);
	}

	function toggleStatusMenu(e: MouseEvent) {
		e.stopPropagation();
		showStatusMenu = !showStatusMenu;
	}

	function handleWindowClick() {
		showStatusMenu = false;
	}

	// Fermer en cliquant dehors
	if (typeof window !== 'undefined') {
		window.addEventListener('click', handleWindowClick);
	}

	// Gestion de l'affichage des détails du projet
	let showProjectDetails = $state(false);

	function toggleProjectDetails(e: MouseEvent) {
		e.stopPropagation();
		showProjectDetails = !showProjectDetails;
	}

	onDestroy(() => {
		currentMenu.set(null);
		if (typeof window !== 'undefined') {
			window.removeEventListener('click', handleWindowClick);
		}
	});
</script>

{#if isListView}
	<div
		data-project-id={projectDetail.id}
		class="bg-secondary border border-[var(--border-color)] rounded-lg px-3 py-2 shadow-[0_8px_20px_0_rgba(0,0,0,0.18)] hover:shadow-[0_10px_24px_0_rgba(0,0,0,0.22)] transition-all duration-200"
	>
		<div class="flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
			{#if showSelection}
				<div class="flex items-center md:self-stretch md:justify-center">
					<input
						type="checkbox"
						class="h-4 w-4 cursor-pointer rounded border-[var(--border-color)]"
						checked={isSelected}
						aria-label={`Select project ${projectDetail.name}`}
						onchange={(event) =>
							onSelectionChange((event.currentTarget as HTMLInputElement).checked)}
					/>
				</div>
			{/if}
			<div class="min-w-0 flex-1">
				<div class="flex items-center gap-2">
					<EditableText
						text="Enter project name"
						bind:value={projectDetail.name}
						maxLength={ProjectDetail.NAME_MAX_LENGTH}
						placeholder={projectDetail.name}
						parentClasses="text-accent min-w-0 max-w-[80%]"
						textClasses="text-sm font-semibold truncate"
						action={async () => {
							await ProjectService.saveDetail(projectDetail);
						}}
					/>
					<div class="relative shrink-0">
						<button
							class="bg-transparent cursor-pointer text-xs flex items-center"
							onclick={toggleStatusMenu}
							type="button"
							title="Project status"
						>
							<span
								class="w-2.5 h-2.5 rounded-full inline-block mr-1.5"
								style={`background-color: ${projectDetail.status.color}`}
							></span>
							{projectDetail.status.status}
							<span class="material-icons-outlined text-[11px] ml-0.5" aria-hidden="true"
								>arrow_drop_down</span
							>
						</button>
						{#if showStatusMenu}
							<ul
								class="absolute top-full right-0 mt-1 w-40 rounded-md border border-[var(--border-color)] bg-[var(--bg-secondary)] shadow-xl py-1 z-30 backdrop-blur-sm"
							>
								{#each statuses as s}
									<li
										class={`flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer select-none transition-colors hover:bg-white/5 rounded-sm ${s === projectDetail.status ? 'bg-white/10' : ''}`}
										onclick={() => selectStatus(s)}
									>
										<span class="w-3 h-3 rounded-full" style={`background-color: ${s.color}`}
										></span>{s.status}
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				</div>

				<div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--text-secondary)]">
					<span class="inline-flex items-center gap-1">
						Reciter:
						<EditableText
							text="Enter project reciter"
							bind:value={projectDetail.reciter}
							maxLength={ProjectDetail.RECITER_MAX_LENGTH}
							placeholder={projectDetail.reciter}
							textClasses="font-semibold text-xs"
							parentClasses="min-w-0 max-w-[180px]"
							action={async () => {
								await ProjectService.saveDetail(projectDetail);
							}}
							inputType="reciters"
						/>
					</span>
					<span>Verses: <span class="font-medium text-[var(--text-primary)]">{projectDetail.verseRange.toString()}</span></span>
					<span>Duration: {projectDetail.duration.getFormattedTime(false)}</span>
					<span>Updated: {projectDetail.updatedAt.toLocaleDateString()}</span>
					<span>Captioned: {projectDetail.percentageCaptioned}%</span>
				</div>
			</div>

			<div class="flex items-center gap-2 md:shrink-0">
				<button class="btn-accent text-xs py-1.5 px-4" onclick={openProjectButtonClick}>Open</button>
				<button
					class="btn btn-secondary btn-sm p-1.5 flex items-center"
					onclick={contextMenu!.createHandler()}
					title="Project actions"
				>
					<span class="material-icons-outlined text-sm">more_horiz</span>
				</button>
			</div>
		</div>
	</div>
{:else}
	<div
		class="bg-secondary backdrop-blur-[10px] border border-[var(--border-color)] rounded-xl shadow-[0_8px_32px_0_rgba(0,0,0,0.37)] flex flex-col justify-between hover:shadow-2xl transition-all duration-300"
	>
		<div>
			<section class="w-full h-40 object-cover rounded-t-lg bg-white/80"></section>
			<div class="px-4 pb-4 relative mt-4">
				<div class="flex justify-between items-start mb-2">
					<EditableText
						text="Enter project name"
						bind:value={projectDetail.name}
						maxLength={ProjectDetail.NAME_MAX_LENGTH}
						placeholder={projectDetail.name}
						parentClasses="text-accent max-w-[80%]"
						textClasses="text-lg font-semibold truncate"
						action={async () => {
							await ProjectService.saveDetail(projectDetail);
						}}
					/>

					<div class="relative">
						<button
							class="bg-transparent cursor-pointer text-xs group hover:-translate-x-3 flex items-center mr-0 duration-300 relative"
							onclick={toggleStatusMenu}
							type="button"
						>
							<span
								class="w-3 h-3 rounded-full inline-block mr-2 duration-300"
								style={`background-color: ${projectDetail.status.color}`}
							></span>
							{projectDetail.status.status}
							<span
								class="material-icons-outlined text-[10px] w-10 duration-300 absolute left-full top-1/2 -translate-y-1/2 scale-75 pointer-events-none opacity-0 group-hover:opacity-60 group-hover:scale-100 group-hover:-translate-x-2"
								aria-hidden="true">arrow_drop_down</span
							>
						</button>
						{#if showStatusMenu}
							<ul
								class="absolute top-full right-0 mt-1 w-40 rounded-md border border-[var(--border-color)] bg-[var(--bg-secondary)] shadow-xl py-1 z-20 backdrop-blur-sm"
							>
								{#each statuses as s}
									<li
										class={`flex items-center gap-2 px-3 py-1.5 text-xs cursor-pointer select-none transition-colors hover:bg-white/5 rounded-sm ${s === projectDetail.status ? 'bg-white/10' : ''}`}
										onclick={() => selectStatus(s)}
									>
										<span class="w-3 h-3 rounded-full" style={`background-color: ${s.color}`}
										></span>{s.status}
									</li>
								{/each}
							</ul>
						{/if}
					</div>
				</div>
				<div class="flex items-center gap-x-1 text-xs text-[var(--text-secondary)] -mb-0.5">
					Reciter: <EditableText
						text="Enter project reciter"
						bind:value={projectDetail.reciter}
						maxLength={ProjectDetail.RECITER_MAX_LENGTH}
						placeholder={projectDetail.reciter}
						textClasses="font-semibold"
						action={async () => {
							await ProjectService.saveDetail(projectDetail);
						}}
						inputType="reciters"
					/>
				</div>
				<p class="text-xs text-[var(--text-secondary)] mb-1">
					Duration: {projectDetail.duration.getFormattedTime(false)}
				</p>
				<p class="text-xs text-[var(--text-secondary)] mb-3 verserange">
					Verses: <span class="font-medium text-[var(--text-primary)]"
						>{projectDetail.verseRange.toString()}</span
					>
				</p>

				<button
					class={'absolute bottom-0 right-0 p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)] opacity-60 hover:opacity-100 transition-all duration-200 cursor-pointer ' +
						(showProjectDetails ? ' translate-y-2' : '')}
					onclick={toggleProjectDetails}
					type="button"
					title={showProjectDetails ? 'Hide details' : 'Show details'}
				>
					<span
						class={'material-icons-outlined text-sm transition-transform duration-200 ' +
							(showProjectDetails ? '-rotate-180' : '')}
					>
						expand_more
					</span>
				</button>

				{#if showProjectDetails}
					<div
						class="project-details space-y-2 mt-3 pb-3 pt-3 border-t border-[var(--border-color)]"
						transition:slide={{ duration: 300 }}
					>
						<div>
							<div class="flex justify-between text-xs text-[var(--text-secondary)] mb-1">
								<span>Captioning</span>
								<span class="font-medium text-[var(--text-primary)]"
									>{projectDetail.percentageCaptioned}%</span
								>
							</div>
							<div class="bg-[var(--border-color)] rounded h-2 overflow-hidden">
								<div
									class="bg-[var(--accent-primary)] h-full rounded transition-all duration-300 ease-in-out"
									style="width: {projectDetail.percentageCaptioned}%;"
								></div>
							</div>
						</div>
						<div class="space-y-2">
							{#each Object.entries(projectDetail.translations) as [language, percentage]}
								<div class="flex justify-between text-xs text-[var(--text-secondary)] mb-1">
									<span>Translation ({language}) </span>
									<span class="font-medium text-[var(--text-primary)]">{percentage}%</span>
								</div>
								<div class="bg-[var(--border-color)] rounded h-2 overflow-hidden">
									<div
										class="bg-[var(--accent-primary)] h-full rounded transition-all duration-300 ease-in-out"
										style="width: {percentage}%;"
									></div>
								</div>
							{/each}
						</div>
					</div>
				{/if}
			</div>
		</div>
		<div class="mt-auto pt-3 border-t border-[var(--border-color)] px-4 pb-4">
			<div class="flex justify-between items-center text-xs text-[var(--text-secondary)] mb-2">
				<span>Created: {projectDetail.createdAt.toLocaleDateString()}</span>
				<span>Updated: {projectDetail.updatedAt.toLocaleDateString()}</span>
			</div>

			<div class="flex space-x-2">
				<button class="btn-accent flex-grow text-xs py-1" onclick={openProjectButtonClick}
					>Open</button
				>
				<button
					class="btn btn-secondary btn-sm p-1.5 flex items-center"
					onclick={contextMenu!.createHandler()}
				>
					<span class="material-icons-outlined text-sm">more_horiz</span>
				</button>
			</div>
		</div>
	</div>
{/if}

<ContextMenu bind:this={contextMenu}>
	<Item on:click={deleteProjectButtonClick}
		><div class="btn-icon danger-color">
			<span class="material-icons-outlined text-sm mr-1">delete</span>Delete project
		</div></Item
	>
</ContextMenu>

<style>
	.rotate-180 {
		transform: rotate(180deg);
	}

	.verserange {
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
</style>
