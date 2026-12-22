<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	// an empty password field keeps the stored secret,
	// so removing one is this explicit, two-step action (PUT clearSecrets).
	let {
		settingKey,
		onCleared,
		label = 'Gespeichertes entfernen',
		confirmLabel = 'Wirklich entfernen?'
	}: { settingKey: string; onCleared: () => void; label?: string; confirmLabel?: string } = $props();

	let confirming = $state(false);
	let busy = $state(false);
	let error = $state('');

	async function clear() {
		if (!confirming) {
			confirming = true;
			return;
		}
		busy = true;
		error = '';
		try {
			const res = await fetch('/api/settings', {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ clearSecrets: [settingKey] })
			});
			const data = await res.json().catch(() => ({}));
			if (res.ok && data.saved) {
				confirming = false;
				onCleared();
				// states derived from the page load (e.g. Protect hub
				// "credentials configured", a tab mounted again) follow the removal.
				await invalidateAll().catch(() => {});
			} else {
				confirming = false;
				error = data.error || 'Entfernen fehlgeschlagen.';
			}
		} catch {
			confirming = false;
			error = 'Entfernen fehlgeschlagen.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="mt-1 flex flex-wrap items-center gap-2">
	<button
		type="button"
		onclick={clear}
		disabled={busy}
		class="min-h-11 px-3 text-xs rounded-md border border-border text-text-secondary hover:text-danger hover:border-danger disabled:opacity-50"
	>
		{confirming ? confirmLabel : label}
	</button>
	{#if confirming && !busy}
		<button type="button" onclick={() => (confirming = false)} class="min-h-11 px-3 text-xs text-text-secondary">Abbrechen</button>
	{/if}
	{#if error}<span class="text-xs text-danger">{error}</span>{/if}
</div>
