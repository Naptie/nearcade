<script lang="ts">
  import { m } from '$lib/paraglide/messages';
  import T from '$lib/ugc/components/T.svelte';
  import { useCopyFeedback } from '$lib/utils/clipboard.svelte';

  interface Props {
    name: string;
    class?: string;
  }

  let { name, class: className = '' }: Props = $props();

  const copyFeedback = useCopyFeedback();
  let displayedText = $state('');
</script>

<div class="flex items-start gap-1.5">
  <div class={className}>
    <T text={name} field="shop_name" bind:displayedText />
  </div>
  <button
    type="button"
    class="btn btn-ghost btn-xs btn-circle shrink-0 transition-opacity {copyFeedback.copied
      ? 'text-success opacity-100'
      : 'opacity-40 hover:opacity-100'}"
    onclick={() => copyFeedback.copy(displayedText || name)}
    title={m.copy()}
    aria-label={m.copy()}
  >
    <i class="fa-solid {copyFeedback.copied ? 'fa-check' : 'fa-copy'} text-xs"></i>
  </button>
</div>
