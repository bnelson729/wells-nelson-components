/**
 * Controls every site uses: naming something new, fields, searching, the segmented and
 * toggle controls, the Undo button, a collapsible section's actions, the Combobox from the
 * keyboard, and drag and drop between and within zones.
 */
import { createRawSnippet, flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Checkbox from '../lib/Checkbox.svelte';
import CollapsibleSection from '../lib/CollapsibleSection.svelte';
import NameModal from '../lib/NameModal.svelte';
import SelectField from '../lib/SelectField.svelte';
import TextField from '../lib/TextField.svelte';
import FieldFixture from './FieldFixture.svelte';
import Combobox from '../lib/Combobox.svelte';
import { ChoiceProps } from './reactive-api.svelte.js';
import { DRAG_PRESS_MS, draggable, dropZone, type DragData } from '../lib/dnd.js';
import SearchBar from '../lib/SearchBar.svelte';
import Segmented from '../lib/Segmented.svelte';
import Toggle from '../lib/Toggle.svelte';
import UndoButton from '../lib/UndoButton.svelte';
import { UndoStack } from '../lib/undo.svelte.js';
import { button, render, settle } from './setup.js';

function type(input: HTMLInputElement, value: string) {
	input.value = value;
	input.dispatchEvent(new Event('input', { bubbles: true }));
	flushSync();
}

function key(el: Element, k: string) {
	el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
	flushSync();
}

describe('fields', () => {
	it('TextField ties its hint, then its error, to the input', () => {
		const hinted = render(TextField, { label: 'Name', hint: 'As people know it.', optional: true });
		const input = hinted.querySelector('input')!;
		expect(hinted.querySelector('label')!.textContent).toBe('Name (optional)');
		expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toBe('As people know it.');

		const wrong = render(TextField, { label: 'Name', hint: 'x', error: 'Add a name.', required: true }).querySelector(
			'input'
		)!;
		expect(wrong.getAttribute('aria-invalid')).toBe('true');
		expect(wrong.getAttribute('aria-required')).toBe('true');
		expect(document.getElementById(wrong.getAttribute('aria-describedby')!)!.textContent).toBe('Add a name.');
	});

	it('SelectField picks a typed value, says so, and labels the select', () => {
		const onchange = vi.fn();
		const el = render(SelectField, {
			label: 'Sort by',
			value: 2,
			options: [
				{ value: 1, label: 'Name' },
				{ value: 2, label: 'Date' }
			],
			hint: 'Done tasks keep their order.',
			onchange
		});
		const select = el.querySelector('select')!;
		expect(el.querySelector('label')!.getAttribute('for')).toBe(select.id);
		expect(select.selectedOptions[0].textContent).toBe('Date');
		expect(document.getElementById(select.getAttribute('aria-describedby')!)!.textContent).toBe(
			'Done tasks keep their order.'
		);
		select.value = '1';
		select.dispatchEvent(new Event('change', { bubbles: true }));
		flushSync();
		expect(onchange).toHaveBeenCalledWith(1);
	});

	it('Field gives any control its id and ARIA wiring', () => {
		const el = render(FieldFixture, { error: 'Pick a time.' });
		const input = el.querySelector('input')!;
		expect(el.querySelector('label')!.getAttribute('for')).toBe(input.id);
		expect(input.getAttribute('aria-invalid')).toBe('true');
		expect(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent).toBe('Pick a time.');
	});

	it('Checkbox takes a description and an error, and fills its row with block', () => {
		const onchange = vi.fn();
		const el = render(Checkbox, {
			label: 'Write the plan',
			description: 'Due Friday',
			error: 'Tick at least one.',
			block: true,
			onchange
		});
		const box = el.querySelector('input')!;
		const described = box
			.getAttribute('aria-describedby')!
			.split(' ')
			.map((id) => document.getElementById(id)!.textContent);
		expect(described).toEqual(['Due Friday', 'Tick at least one.']);
		expect(el.querySelector('.checkbox-field')!.classList.contains('block')).toBe(true);
		box.click();
		flushSync();
		expect(onchange).toHaveBeenCalledWith(true);
	});

	it('Checkbox shows partly picked as a dash, and a tick clears it', () => {
		const onchange = vi.fn();
		const el = render(Checkbox, { label: 'Animals', indeterminate: true, onchange });
		const box = el.querySelector('input')!;
		expect(box.indeterminate).toBe(true);
		expect(el.querySelector('.dash')).not.toBeNull();
		box.click();
		flushSync();
		expect(box.indeterminate).toBe(false);
		expect(onchange).toHaveBeenCalledWith(true);
	});
});

describe('NameModal', () => {
	const dialog = () => document.querySelector('dialog')!;
	const field = () => dialog().querySelector('input')!;
	const submitButton = () => [...dialog().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Create')!;

	it('refuses a blank name and what validate turns down, then submits the trimmed value and closes', async () => {
		const onsubmit = vi.fn();
		const onclose = vi.fn();
		render(NameModal, {
			open: true,
			title: 'New list',
			label: 'List name',
			validate: (v: string) => (v === 'Taken' ? 'That name is taken.' : null),
			onsubmit,
			onclose
		});
		submitButton().click();
		await settle();
		expect(field().getAttribute('aria-invalid')).toBe('true');
		expect(dialog().textContent).toContain('Add a name.');

		type(field(), 'Taken');
		submitButton().click();
		await settle();
		expect(dialog().textContent).toContain('That name is taken.');
		expect(onsubmit).not.toHaveBeenCalled();

		type(field(), '  Groceries ');
		submitButton().click();
		await settle();
		expect(onsubmit).toHaveBeenCalledWith('Groceries');
		expect(dialog().hasAttribute('open')).toBe(false);
		// Closed by creating, not by the person backing out.
		expect(onclose).not.toHaveBeenCalled();
	});

	it('stays open with the error when submitting fails', async () => {
		const onclose = vi.fn();
		render(NameModal, {
			open: true,
			title: 'Add admin',
			label: 'Email address',
			type: 'email',
			value: 'a@b.co',
			errorAction: 'add the admin',
			onsubmit: () => Promise.reject(new Error('offline')),
			onclose
		});
		expect(field().value).toBe('a@b.co');
		submitButton().click();
		await settle();
		expect(onclose).not.toHaveBeenCalled();
		expect(dialog().textContent).toContain("Couldn't add the admin");
	});
});

describe('SearchBar', () => {
	it('names the field by its placeholder and clears it with one tap', () => {
		const el = render(SearchBar, { placeholder: 'Search items' });
		const input = el.querySelector('input')!;
		expect(input.type).toBe('search');
		expect(input.getAttribute('aria-label')).toBe('Search items');
		expect(el.querySelector('[aria-label="Clear search"]')).toBeNull();

		type(input, 'milk');
		const clear = el.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!;
		clear.click();
		flushSync();
		expect(input.value).toBe('');
		expect(el.querySelector('[aria-label="Clear search"]')).toBeNull();
	});
});

describe('Segmented', () => {
	it('is a named radio group that reports the chosen value', () => {
		const onchange = vi.fn();
		const el = render(Segmented, {
			label: 'Units',
			value: true,
			options: [
				{ value: true, label: 'Metric' },
				{ value: false, label: 'Imperial' }
			],
			onchange
		});
		expect(el.querySelector('legend')!.textContent).toBe('Units');
		const [metric, imperial] = el.querySelectorAll<HTMLInputElement>('input[type="radio"]');
		expect(metric.checked).toBe(true);
		imperial.click();
		flushSync();
		expect(onchange).toHaveBeenCalledWith(false);
		expect(imperial.closest('label')!.classList.contains('selected')).toBe(true);
	});

	it('can draw its options, still named by their labels', () => {
		const el = render(Segmented, {
			label: 'Size',
			value: 's',
			options: [
				{ value: 's', label: 'Small' },
				{ value: 'l', label: 'Large' }
			],
			option: createRawSnippet((o: () => { label: string }, chosen: () => boolean) => ({
				render: () => `<b>${o().label[0]}${chosen() ? '*' : ''}</b>`
			}))
		});
		const radios = el.querySelectorAll<HTMLInputElement>('input[type="radio"]');
		expect([...radios].map((r) => r.getAttribute('aria-label'))).toEqual(['Small', 'Large']);
		expect([...el.querySelectorAll('label b')].map((b) => b.textContent)).toEqual(['S*', 'L']);
	});

	it('can be disabled as a whole', () => {
		const el = render(Segmented, {
			label: 'Size',
			value: 's',
			disabled: true,
			options: [{ value: 's', label: 'Small' }]
		});
		expect(el.querySelector('fieldset')!.disabled).toBe(true);
	});
});

describe('Toggle', () => {
	it('is a labelled switch that reports its state', () => {
		const onchange = vi.fn();
		const el = render(Toggle, { label: 'Show all', onchange });
		const input = el.querySelector('input')!;
		expect(input.getAttribute('role')).toBe('switch');
		expect(input.closest('label')!.textContent).toContain('Show all');
		input.click();
		flushSync();
		expect(onchange).toHaveBeenCalledWith(true);
	});
});

describe('UndoButton', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('appears with what it would undo, undoes it, and goes away', async () => {
		const stack = new UndoStack();
		const el = render(UndoButton, { stack });
		expect(el.querySelector('button')).toBeNull();

		const undo = vi.fn();
		stack.push({ undo, label: 'Got Milk' });
		flushSync();
		const b = el.querySelector('button')!;
		expect(b.closest('[role="status"]')).toBeTruthy();
		expect(b.textContent?.replace(/\s+/g, ' ').trim()).toBe('Got Milk. Undo');

		b.click();
		await settle();
		expect(undo).toHaveBeenCalledOnce();
		expect(el.querySelector('button')).toBeNull();
	});

	it('stays up while the pointer is on it', () => {
		const stack = new UndoStack();
		const el = render(UndoButton, { stack });
		stack.push({ undo: vi.fn(), label: 'Got Milk' });
		flushSync();
		el.querySelector('button')!.dispatchEvent(new Event('pointerenter'));
		vi.advanceTimersByTime(20_000);
		flushSync();
		expect(el.querySelector('button')).toBeTruthy();
		el.querySelector('button')!.dispatchEvent(new Event('pointerleave'));
		vi.advanceTimersByTime(9_000);
		flushSync();
		expect(el.querySelector('button')).toBeNull();
	});
});

describe('CollapsibleSection actions', () => {
	it('collapses from the chevron or the name, and runs add and edit', () => {
		const onexpandedchange = vi.fn();
		const onadd = vi.fn();
		const onedit = vi.fn();
		const el = render(CollapsibleSection, {
			title: 'Dairy',
			count: 2,
			expanded: true,
			onexpandedchange,
			onadd,
			addLabel: 'Add item to Dairy',
			onedit,
			editLabel: 'Edit Dairy',
			children: () => {}
		});
		el.querySelector<HTMLButtonElement>('.collapse')!.click();
		button(el, 'Dairy').click();
		expect(onexpandedchange).toHaveBeenCalledTimes(2);
		el.querySelector<HTMLButtonElement>('[aria-label="Add item to Dairy"]')!.click();
		el.querySelector<HTMLButtonElement>('[aria-label="Edit Dairy"]')!.click();
		expect(onadd).toHaveBeenCalledOnce();
		expect(onedit).toHaveBeenCalledOnce();
		expect(el.textContent).toContain('2');
	});

	it('counts with the right plural, and names add and edit after the section by default', () => {
		const one = render(CollapsibleSection, {
			title: 'Dairy',
			count: 1,
			expanded: true,
			onadd: () => {},
			onedit: () => {},
			children: () => {}
		});
		expect(one.querySelector('.badge')!.textContent).toContain('1 item');
		expect(one.querySelector('.badge')!.textContent).not.toContain('1 items');
		expect(one.querySelector('button[aria-label="Add to Dairy"]')).toBeTruthy();
		expect(one.querySelector('button[aria-label="Edit Dairy"]')).toBeTruthy();
		const three = render(CollapsibleSection, { title: 'Fridge', count: 3, expanded: true, children: () => {} });
		expect(three.querySelector('.badge')!.textContent).toContain('3 items');
	});

	it('hides its rows while collapsed and says so', () => {
		const el = render(CollapsibleSection, { title: 'Dairy', count: 0, expanded: false, children: () => {} });
		expect(el.querySelector('ul')!.hidden).toBe(true);
		expect(button(el, 'Dairy').getAttribute('aria-expanded')).toBe('false');
	});

	it('titles the section with a heading, and keeps the chevron out of the tab order', () => {
		const el = render(CollapsibleSection, { title: 'Dairy', count: 1, expanded: true, children: () => {} });
		const heading = el.querySelector('h2')!;
		expect(heading.querySelector('button')!.textContent).toBe('Dairy');
		const chevron = el.querySelector('.collapse')!;
		expect(chevron.getAttribute('tabindex')).toBe('-1');
		expect(chevron.getAttribute('aria-hidden')).toBe('true');

		const nested = render(CollapsibleSection, {
			title: 'Fridge',
			count: 0,
			expanded: true,
			headingLevel: 3,
			children: () => {}
		});
		expect(nested.querySelector('h3')!.textContent).toBe('Fridge');
	});
});

describe('Combobox from the keyboard', () => {
	const options = [
		{ id: 'c1', label: 'Dairy' },
		{ id: 'c2', label: 'Produce' }
	];

	function setup() {
		const el = render(Combobox, { label: 'Category', options });
		const input = el.querySelector('input')!;
		input.dispatchEvent(new FocusEvent('focus'));
		flushSync();
		return { el, input };
	}

	it('picks an option with the arrows and Enter', () => {
		const { el, input } = setup();
		key(input, 'ArrowDown');
		key(input, 'Enter');
		expect(input.value).toBe('Produce');
		expect(el.querySelector('[role="listbox"]')).toBeNull();
	});

	it('offers to create what was typed, and reuses an option typed in another case', () => {
		const { el, input } = setup();
		type(input, 'Bakery');
		const create = [...el.querySelectorAll('[role="option"]')].at(-1)!;
		expect(create.textContent).toBe('Create “Bakery”');

		type(input, '  dairy ');
		// An exact match (ignoring case and spaces) is the existing option, not a new one.
		expect([...el.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual(['Dairy']);
	});

	it('closes on Escape without picking', () => {
		const { el, input } = setup();
		expect(input.getAttribute('aria-expanded')).toBe('true');
		key(input, 'Escape');
		expect(input.getAttribute('aria-expanded')).toBe('false');
		expect(el.querySelector('[role="listbox"]')).toBeNull();
	});
});

describe('drag and drop', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		// jsdom lays nothing out and doesn't scroll.
		document.elementsFromPoint = () => [];
		window.scrollBy = vi.fn();
		window.scrollTo = vi.fn();
	});
	afterEach(() => {
		vi.useRealTimers();
		document.body.innerHTML = '';
	});

	/** Point `document.elementsFromPoint` at `el` (jsdom lays nothing out). */
	function under(el: Element) {
		document.elementsFromPoint = () => [el];
	}
	function box(el: Element, top: number, height = 40) {
		el.getBoundingClientRect = () => ({ top, bottom: top + height, height, left: 0, width: 300 }) as DOMRect;
	}
	const pointer = (type: string, x: number, y: number) =>
		new PointerEvent(type, { bubbles: true, pointerId: 1, clientX: x, clientY: y, button: 0 });

	function setupZones() {
		const zone = document.createElement('ul');
		const other = document.createElement('div');
		const rows = ['a', 'b', 'c'].map((id, i) => {
			const li = document.createElement('li');
			li.dataset.dndItem = '';
			li.textContent = id;
			box(li, 200 + i * 40);
			zone.append(li);
			return li;
		});
		document.body.append(zone, other);
		box(zone, 200, 120);
		const ondrop = vi.fn();
		const onOther = vi.fn();
		const zoneAction = dropZone(zone, { accepts: (d: DragData) => d.type === 'row', ordered: true, ondrop });
		const otherAction = dropZone(other, { accepts: (d: DragData) => d.type === 'row', ondrop: onOther });
		const drag = draggable(rows[0], { data: { type: 'row', id: 'a' } });
		return {
			zone,
			other,
			rows,
			ondrop,
			onOther,
			destroy: () => [zoneAction, otherAction, drag].forEach((a) => a?.destroy?.())
		};
	}

	it('starts only after a still press, and reports where in an ordered zone it was dropped', () => {
		const { zone, rows, ondrop, destroy } = setupZones();
		rows[0].dispatchEvent(pointer('pointerdown', 10, 210));
		vi.advanceTimersByTime(DRAG_PRESS_MS + 10);
		under(zone);
		window.dispatchEvent(pointer('pointermove', 10, 315));
		window.dispatchEvent(pointer('pointerup', 10, 315));
		// Below every row (the dragged one doesn't count): the end of the zone.
		expect(ondrop).toHaveBeenCalledWith({ type: 'row', id: 'a' }, 2);
		destroy();
	});

	it('is cancelled by moving before the press is long enough (a scroll)', () => {
		const { zone, rows, ondrop, destroy } = setupZones();
		rows[0].dispatchEvent(pointer('pointerdown', 10, 210));
		window.dispatchEvent(pointer('pointermove', 10, 260));
		vi.advanceTimersByTime(DRAG_PRESS_MS + 10);
		under(zone);
		window.dispatchEvent(pointer('pointerup', 10, 260));
		expect(ondrop).not.toHaveBeenCalled();
		destroy();
	});

	it('drops on an unordered zone, and Escape cancels a drag', () => {
		const { other, rows, onOther, destroy } = setupZones();
		rows[0].dispatchEvent(pointer('pointerdown', 10, 210));
		vi.advanceTimersByTime(DRAG_PRESS_MS + 10);
		under(other);
		window.dispatchEvent(pointer('pointermove', 400, 210));
		expect(other.classList.contains('dnd-over')).toBe(true);
		window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
		expect(onOther).not.toHaveBeenCalled();
		expect(other.classList.contains('dnd-over')).toBe(false);

		rows[0].dispatchEvent(pointer('pointerdown', 10, 210));
		vi.advanceTimersByTime(DRAG_PRESS_MS + 10);
		window.dispatchEvent(pointer('pointermove', 400, 210));
		window.dispatchEvent(pointer('pointerup', 400, 210));
		expect(onOther).toHaveBeenCalledWith({ type: 'row', id: 'a' }, 0);
		destroy();
	});
});

describe('Combobox choice set from outside', () => {
	it('shows a choice the app fills in, and leaves typed text alone', async () => {
		const props = new ChoiceProps('Section', [
			{ id: 'd1', label: 'Produce' },
			{ id: 'd2', label: 'Dairy and eggs' }
		]);
		const el = render(Combobox, props as unknown as Record<string, unknown>);
		const input = el.querySelector('input')!;
		expect(input.value).toBe('');

		props.choice = { id: 'd2' };
		flushSync();
		expect(input.value).toBe('Dairy and eggs');

		// Typing in another case keeps what was typed (it still means the same option).
		type(input, 'produce');
		flushSync();
		expect(input.value).toBe('produce');
	});
});

describe('ChoiceCards and Field group', () => {
	it('ChoiceCards is a radio group of cards: picks one, describes each', async () => {
		const { default: ChoiceCards } = await import('../lib/ChoiceCards.svelte');
		const onchange = vi.fn();
		const el = render(ChoiceCards, {
			label: 'Plan',
			value: 'a',
			onchange,
			options: [
				{ value: 'a', title: 'Small', description: 'For one person.' },
				{ value: 'b', title: 'Large', description: 'For a team.' }
			]
		});
		const group = el.querySelector('[role="radiogroup"]')!;
		expect(document.getElementById(group.getAttribute('aria-labelledby')!)!.textContent).toBe('Plan');
		const radios = [...el.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
		expect(radios.map((r) => r.checked)).toEqual([true, false]);
		expect(document.getElementById(radios[1].getAttribute('aria-describedby')!)!.textContent).toBe('For a team.');
		radios[1].checked = true;
		radios[1].dispatchEvent(new Event('change', { bubbles: true }));
		flushSync();
		expect(onchange).toHaveBeenCalledWith('b');
		expect(el.querySelectorAll('.card.selected')).toHaveLength(1);
	});

	it('Field group is a fieldset with a legend and the hint tied to it', async () => {
		const { default: GroupFixture } = await import('./GroupFixture.svelte');
		const el = render(GroupFixture, {});
		const fieldset = el.querySelector('fieldset')!;
		expect(fieldset.querySelector('legend')!.textContent).toBe('Labels');
		expect(document.getElementById(fieldset.getAttribute('aria-describedby')!)!.textContent).toBe('1 of 2 picked');
		expect(fieldset.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
	});
});

describe('TextField inputClass', () => {
	it('puts the class on the input, and class on the wrapper', () => {
		const el = render(TextField, { label: 'Code', class: 'outer', inputClass: 'big-code' });
		expect(el.querySelector('input')!.classList.contains('big-code')).toBe(true);
		expect(el.querySelector('.field')!.classList.contains('outer')).toBe(true);
	});
});
