<script lang="ts">
	import type { Snippet } from 'svelte';
	import FieldLabel from './FieldLabel.svelte';
	import FieldMessage from './FieldMessage.svelte';
	import type { FieldControl, FieldProps } from './forms.js';

	/**
	 * A label, hint and error around any control that has no field component of its own (a date and
	 * time input, a textarea, a native control). The control gets its id and ARIA attributes from
	 * the snippet's argument:
	 *
	 *   <Field label="Starts" hint="Local time." {error}>
	 *     {#snippet children(control)}<input type="datetime-local" {...control} bind:value={start} />{/snippet}
	 *   </Field>
	 *
	 * `group` labels several controls at once (a set of checkboxes): a <fieldset> with the label as
	 * its <legend>, the hint and error tied to the whole group. The snippet's argument can be ignored.
	 */
	let {
		label,
		hideLabel = false,
		hint,
		error,
		required = false,
		optional = false,
		group = false,
		children,
		class: className
	}: Omit<FieldProps, 'disabled'> & {
		children: Snippet<[FieldControl]>;
		/** Several controls under one label: a <fieldset> with a <legend>. */
		group?: boolean;
		/** Last resort: a class on the root element. */
		class?: string;
	} = $props();

	const id = $props.id();
	const messageId = `${id}-msg`;
	const control = $derived<FieldControl>({
		id,
		'aria-describedby': error || hint ? messageId : undefined,
		'aria-invalid': error ? 'true' : undefined,
		'aria-required': required || undefined
	});
</script>

{#if group}
	<fieldset
		class={['field', 'group', className]}
		aria-describedby={control['aria-describedby']}
		aria-invalid={control['aria-invalid']}
		aria-required={control['aria-required']}
	>
		<FieldLabel as="legend" {label} {hideLabel} {required} {optional} />
		{@render children(control)}
		<FieldMessage id={messageId} {error} {hint} />
	</fieldset>
{:else}
	<div class={['field', className]}>
		<FieldLabel {label} for={id} {hideLabel} {required} {optional} />
		{@render children(control)}
		<FieldMessage id={messageId} {error} {hint} />
	</div>
{/if}

<style>
	.field {
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}
	.group {
		border: none;
		margin: 0;
		padding: 0;
		min-width: 0;
	}
	.group > :global(legend) {
		padding: 0;
		margin-bottom: var(--space-2);
	}
</style>
