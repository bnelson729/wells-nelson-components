<script lang="ts" generics="T extends string | number | boolean">
	import FieldMessage from './FieldMessage.svelte';
	import FieldLabel from './FieldLabel.svelte';
	import type { FieldProps } from './forms.js';

	/**
	 * One of several options that each need a sentence (a plan, a template, a mode): a radio group
	 * drawn as a grid of cards, each with a title and an optional description. For two to five short
	 * options use `Segmented`; for picking several, `Checkbox block`. Arrow keys move between cards,
	 * as in any radio group, and the chosen card stays visible in forced colors.
	 */
	let {
		label,
		options,
		value = $bindable(),
		hideLabel = false,
		hint,
		error,
		required = false,
		optional = false,
		disabled = false,
		minWidth = '14rem',
		onchange,
		class: className
	}: FieldProps & {
		options: readonly { value: T; title: string; description?: string; disabled?: boolean }[];
		/** The chosen option; null while none is. */
		value: T | null;
		/** The narrowest a card gets before the grid wraps to fewer columns (a CSS length). */
		minWidth?: string;
		onchange?: (value: T) => void;
		/** Last resort: a class on the root element. */
		class?: string;
	} = $props();

	const id = $props.id();
	const messageId = `${id}-msg`;
	const labelId = `${id}-label`;
</script>

<fieldset
	class={['choice-cards', className]}
	{disabled}
	role="radiogroup"
	aria-labelledby={labelId}
	aria-describedby={error || hint ? messageId : undefined}
	aria-invalid={error ? 'true' : undefined}
	aria-required={required || undefined}
>
	<FieldLabel as="legend" id={labelId} {label} {hideLabel} {required} {optional} />
	<div class="cards" style:--choice-min={minWidth}>
		{#each options as option, i (i)}
			<label class={['card', option.value === value && 'selected', option.disabled && 'disabled']}>
				<input
					type="radio"
					name={id}
					checked={option.value === value}
					disabled={option.disabled}
					aria-describedby={option.description ? `${id}-${i}-desc` : undefined}
					onchange={() => {
						value = option.value;
						onchange?.(option.value);
					}}
				/>
				<span class="title">{option.title}</span>
				{#if option.description}<span id={`${id}-${i}-desc`} class="description">{option.description}</span>{/if}
			</label>
		{/each}
	</div>
	<FieldMessage id={messageId} {error} {hint} />
</fieldset>

<style>
	.choice-cards {
		border: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
		min-width: 0;
	}
	.choice-cards > :global(legend) {
		padding: 0;
		margin-bottom: var(--space-2);
	}
	.cards {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(min(100%, var(--choice-min)), 1fr));
		gap: var(--space-2);
	}
	.card {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: var(--space-1);
		min-height: var(--tap, 2.75rem);
		padding: var(--space-3);
		border: 1px solid var(--control-border);
		border-radius: var(--radius);
		background: var(--surface);
		cursor: pointer;
		transition:
			border-color var(--duration-fast),
			background-color var(--duration-fast);
	}
	.card:hover:not(.disabled) {
		background: var(--surface-hover);
	}
	.title {
		font-weight: var(--weight-semibold);
		overflow-wrap: anywhere;
	}
	.description {
		font-size: var(--text-sm);
		color: var(--muted);
		overflow-wrap: anywhere;
	}
	.card.selected {
		border-color: var(--accent);
		background: var(--accent-soft);
		box-shadow: 0 0 0 1px var(--accent);
	}
	.choice-cards[aria-invalid='true'] .card {
		border-color: var(--danger);
	}
	/* The real input covers the card (invisible), so every tap lands on it. */
	input {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		margin: 0;
		opacity: 0;
		cursor: pointer;
	}
	.card:has(input:focus-visible) {
		outline: 2px solid var(--focus, var(--accent));
		outline-offset: 2px;
	}
	.disabled,
	fieldset:disabled .card {
		opacity: 0.55;
		cursor: not-allowed;
	}
	input:disabled {
		cursor: not-allowed;
	}
	/* Forced colors drop the fill and shadow that mark the chosen card: ring it with the highlight. */
	@media (forced-colors: active) {
		.card.selected {
			outline: 3px solid Highlight;
			outline-offset: -1px;
		}
	}
</style>
