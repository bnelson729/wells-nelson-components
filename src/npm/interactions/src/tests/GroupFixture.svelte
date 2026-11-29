<script lang="ts">
	import Checkbox from '../lib/Checkbox.svelte';
	import Field from '../lib/Field.svelte';
</script>

<Field label="Labels" group hint="1 of 2 picked">
	{#snippet children()}
		<Checkbox label="Home" checked />
		<Checkbox label="Work" />
	{/snippet}
</Field>
