<script lang="ts">
	import { openExternalUrl } from '$lib/platform/runtime';

	let {
		url,
		label
	}: {
		url: string;
		label: string;
	} = $props();
</script>

<button
	class="hover:text-[var(--accent-primary)] transition-colors bg-transparent border-none p-0 cursor-pointer text-[inherit]"
	onclick={async () => {
		await openExternalUrl(url);
	}}>{label}</button
>
