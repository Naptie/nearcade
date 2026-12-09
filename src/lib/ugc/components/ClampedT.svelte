<script lang="ts">
  import type { UgcTranslationField } from '../types';
  import T from './T.svelte';
  import TranslationToggle from './TranslationToggle.svelte';

  interface Props {
    text: string;
    field: UgcTranslationField;
    translation?: string | null;
    tag?: 'h3' | 'span' | 'p' | 'div';
    class?: string;
    title?: string;
  }

  let {
    text,
    field,
    translation = null,
    tag = 'span',
    class: className = '',
    title
  }: Props = $props();

  let el = $state<HTMLElement | null>(null);
  let isClamped = $state(false);
  let showOriginal = $state(false);
  let hasTranslation = $state(false);

  $effect(() => {
    const node = el;
    if (!node) return;
    void text;
    void showOriginal;
    void hasTranslation;

    const update = () => {
      const clamped = node.scrollHeight > node.clientHeight + 1;
      if (clamped !== isClamped) {
        isClamped = clamped;
      }
    };

    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  });
</script>

<div class={isClamped && hasTranslation ? 'flex items-end gap-1' : ''}>
  <svelte:element
    this={tag}
    bind:this={el}
    class="line-clamp-2 {className} {isClamped && hasTranslation ? 'min-w-0 flex-1' : ''}"
    {title}
  >
    <T
      {text}
      {field}
      {translation}
      showBadge={!(isClamped && hasTranslation)}
      bind:showOriginal
      bind:hasTranslation
    />
  </svelte:element>
  {#if isClamped && hasTranslation}
    <TranslationToggle bind:showOriginal showLabel={false} class="mb-0.5 shrink-0" />
  {/if}
</div>
