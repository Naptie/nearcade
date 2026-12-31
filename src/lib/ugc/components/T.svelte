<script lang="ts">
  /* eslint svelte/no-at-html-tags: "off" */
  import { render, strip } from '$lib/utils/markdown';
  import { fade } from 'svelte/transition';
  import { untrack } from 'svelte';
  import { normalizeUgcText, translationCacheKey } from '../hash';
  import { onUgcTranslated, peekUgcTranslation, resolveUgcTextState } from '../client';
  import { UGC_TRANSLATION_ENABLED } from '$lib/constants';
  import type { UgcTranslationField } from '../types';
  import TranslationToggle from './TranslationToggle.svelte';

  interface Props {
    /** Original user-generated text. */
    text: string;
    /** Which user-facing UGC field this is — gates on the reader's opt-in. */
    field: UgcTranslationField;
    /** Pre-resolved translation (e.g. `_t` attached by a server loader). When
     * present the fetch round-trip is skipped entirely. */
    translation?: string | null;
    /** Render as sanitized Markdown instead of plain text. */
    markdown?: boolean;
    /** Render Markdown source as stripped plain text (list excerpts). */
    excerpt?: boolean;
    /** Whether the toggle button flips to the original on click. Disable inside
     * buttons, where a nested interactive element is invalid markup. */
    toggleable?: boolean;
    /** Whether to render the inline translation toggle button. Disable when a
     * parent component (e.g. Comment) places the toggle elsewhere in its layout. */
    showBadge?: boolean;
    /** Optional bindable state so paired `<T>` instances (e.g. truncated text
     * + hover tooltip) flip between translation and original together. */
    showOriginal?: boolean;
    /** Optional bindable state reporting whether an active translation is
     * available for this text. */
    hasTranslation?: boolean;
    /** Optional bindable reporting the text currently shown (translation or original). */
    displayedText?: string;
    class?: string;
  }

  let {
    text,
    field,
    translation = null,
    markdown = false,
    excerpt = false,
    toggleable = true,
    showBadge = true,
    showOriginal = $bindable(false),
    hasTranslation = $bindable(false),
    // Write-only bindable: it's only reported to the parent, never read here.
    // eslint-disable-next-line no-useless-assignment
    displayedText = $bindable(),
    class: className = ''
  }: Props = $props();

  // Original first: the translation is a progressive upgrade that swaps in
  // when (and only when) the write-time job has cached one and the reader
  // opted into translating this field.
  let fetched = $state<string | null>(null);
  let renderedHtml = $state('');
  let strippedText = $state('');

  const normalized = $derived(normalizeUgcText(text));
  const effectiveTranslation = $derived(
    translation && normalizeUgcText(translation) !== normalized ? translation : null
  );
  const translated = $derived(effectiveTranslation ?? fetched);
  const displayed = $derived(showOriginal ? text : (translated ?? text));

  $effect(() => {
    displayedText = displayed;
  });

  $effect(() => {
    hasTranslation = UGC_TRANSLATION_ENABLED && Boolean(translated);
  });

  $effect(() => {
    // A reused instance showing new text must not keep the old translation.
    const current = normalized;
    fetched = null;
    showOriginal = false;
    // Site-wide switch — never fetch/fade while off (see constants.ts).
    if (!UGC_TRANSLATION_ENABLED || !current || effectiveTranslation) return;

    const rawText = untrack(() => text);
    const memo = peekUgcTranslation(rawText, field);
    if (memo && memo !== current) {
      fetched = memo;
      return;
    }

    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    const accept = (result: string): void => {
      if (!cancelled && result && result !== current) fetched = result;
    };
    // resolveUgcTextState gates on the reader's opt-in and returns 'pending'
    // when the server has work queued — the poller then calls `accept`.
    void resolveUgcTextState(rawText, field).then((status) => {
      if (cancelled) return;
      if (status.state === 'cached') {
        accept(status.text);
      } else if (status.state === 'pending') {
        unsubscribe = onUgcTranslated(translationCacheKey(status.hash, status.locale), accept);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  });

  $effect(() => {
    if (!markdown && !excerpt) {
      renderedHtml = '';
      strippedText = '';
      return;
    }
    // The badge flips to the original text on click — render whatever is
    // currently selected.
    const source = displayed;
    let stale = false;
    if (excerpt) {
      void strip(source).then((plain) => {
        if (!stale) strippedText = plain;
      });
    } else {
      void render(source).then((html) => {
        if (!stale) renderedHtml = html;
      });
    }
    return () => {
      stale = true;
    };
  });
</script>

{#if markdown}
  <!-- display: contents keeps the wrapper spans transparent to layout so the
      rendered markdown remains the container's *effective* children —
      container selectors like `*:my-0` keep working exactly as they did
      before this component existed. -->
  <span class="contents {className ?? ''}">
    {#key showOriginal}
      <span class="contents">
        {@html renderedHtml}
      </span>
    {/key}
  </span>
  {#if showBadge && hasTranslation}
    <TranslationToggle
      bind:showOriginal
      {toggleable}
      showLabel
      class="ml-1 self-start align-middle"
    />
  {/if}
{:else}
  <span class={className}>
    {#key showOriginal}
      <span in:fade={{ duration: 250 }}>{excerpt ? strippedText : displayed}</span>
    {/key}
  </span>
  {#if showBadge && hasTranslation}
    <TranslationToggle
      bind:showOriginal
      {toggleable}
      showLabel={false}
      class="ml-1 self-start align-middle"
    />
  {/if}
{/if}
