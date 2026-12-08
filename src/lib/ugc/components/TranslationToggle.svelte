<script lang="ts">
  import { m } from '$lib/paraglide/messages';

  interface Props {
    /** Whether the original text is currently displayed instead of the translation. */
    showOriginal?: boolean;
    /** Whether clicking toggles between translation and original. Disable inside
     * buttons/tooltips where nested interactive markup is invalid. */
    toggleable?: boolean;
    /** Whether to show the text label alongside the icon (hidden on `<sm`). */
    showLabel?: boolean;
    class?: string;
  }

  let {
    showOriginal = $bindable(false),
    toggleable = true,
    showLabel = true,
    class: className = ''
  }: Props = $props();

  const label = $derived(
    showOriginal ? m.ai_translation_show_translation() : m.ai_translation_show_original()
  );

  /**
   * Click the translation toggle to flip between translation and original. The
   * click is swallowed so wrapping links/cards (shop cards navigate to the
   * detail page, globe cards re-select the shop) don't fire — preventDefault
   * stops the anchor's navigation, stopPropagation stops delegated handlers.
   */
  const toggleOriginal = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
    showOriginal = !showOriginal;
  };
</script>

{#if toggleable}
  <button
    type="button"
    class="btn btn-xs gap-1 font-normal text-nowrap {showOriginal
      ? 'btn-neutral'
      : 'btn-ghost'} {className}"
    aria-pressed={showOriginal}
    aria-label={label}
    title={m.ai_translated_disclosure()}
    onclick={toggleOriginal}
  >
    <i class="fa-solid fa-language text-xs" aria-hidden="true"></i>
    {#if showLabel}<span class="not-sm:hidden">{label}</span>{/if}
  </button>
{:else}
  <span
    class="badge badge-soft badge-xs gap-1 font-normal text-nowrap {className}"
    aria-label={label}
    title={m.ai_translated_disclosure()}
  >
    <i class="fa-solid fa-language text-xs" aria-hidden="true"></i>
    {#if showLabel}<span class="not-sm:hidden">{label}</span>{/if}
  </span>
{/if}
