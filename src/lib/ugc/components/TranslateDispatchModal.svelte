<script lang="ts">
  import { m } from '$lib/paraglide/messages';
  import { getLocale } from '$lib/paraglide/runtime';
  import { SvelteSet } from 'svelte/reactivity';
  import { UGC_LOCALES, type UgcLocale } from '../types';
  import { ugcLanguageLabel } from '../labels';

  let {
    open,
    count,
    busy = false,
    onclose,
    onconfirm
  }: {
    open: boolean;
    count: number;
    busy?: boolean;
    onclose: () => void;
    onconfirm: (targets: UgcLocale[], force: boolean) => void | Promise<void>;
  } = $props();

  let selected = new SvelteSet<UgcLocale>(UGC_LOCALES);
  let force = $state(false);

  // Reset defaults each time the modal opens.
  $effect(() => {
    if (open) {
      selected.clear();
      for (const locale of UGC_LOCALES) selected.add(locale);
      force = false;
    }
  });

  const toggle = (locale: UgcLocale) => {
    if (selected.has(locale)) {
      selected.delete(locale);
    } else {
      selected.add(locale);
    }
  };

  const submit = () => {
    if (busy || selected.size === 0) return;
    const ordered = UGC_LOCALES.filter((locale) => selected.has(locale));
    void onconfirm(ordered, force);
  };
</script>

<dialog class="modal" class:modal-open={open}>
  <div class="modal-box max-w-md">
    <div class="space-y-4">
      <div class="flex items-center justify-between">
        <h3 class="flex items-center gap-2 text-lg font-bold">
          <i class="fa-solid fa-language text-info"></i>
          {m.admin_ugc_translate_modal_title()}
        </h3>
        <button
          class="btn btn-ghost btn-sm btn-circle"
          onclick={onclose}
          disabled={busy}
          aria-label={m.close()}
        >
          <i class="fa-solid fa-xmark fa-lg"></i>
        </button>
      </div>

      <p class="text-base-content/70 text-sm">
        {m.admin_ugc_translate_modal_description({ count: String(count) })}
      </p>

      <div class="space-y-2">
        <span class="text-base-content/80 text-xs font-medium">
          {m.admin_ugc_translate_select_languages()}
        </span>
        <div class="divide-base-200 border-base-300 divide-y rounded-lg border">
          {#each UGC_LOCALES as locale (locale)}
            <label
              class="hover:bg-base-200/50 flex cursor-pointer items-center justify-between px-3 py-2.5 transition-colors"
            >
              <span class="flex items-center gap-2.5">
                <input
                  type="checkbox"
                  class="checkbox checkbox-sm checkbox-info"
                  checked={selected.has(locale)}
                  disabled={busy}
                  onchange={() => toggle(locale)}
                />
                <span class="text-sm font-medium">{ugcLanguageLabel(locale, getLocale())}</span>
              </span>
              <span class="badge badge-ghost badge-sm font-mono">{locale.toUpperCase()}</span>
            </label>
          {/each}
        </div>
      </div>

      <label class="flex cursor-pointer items-start gap-2.5">
        <input
          type="checkbox"
          class="checkbox checkbox-sm mt-0.5"
          bind:checked={force}
          disabled={busy}
        />
        <span class="text-base-content/70 text-xs leading-relaxed">
          {m.admin_ugc_translate_force_label()}
        </span>
      </label>

      <div class="modal-action mt-4">
        <button class="btn btn-ghost btn-sm" onclick={onclose} disabled={busy}>
          {m.cancel()}
        </button>
        <button class="btn btn-info btn-sm" onclick={submit} disabled={busy || selected.size === 0}>
          {#if busy}
            <span class="loading loading-spinner loading-xs"></span>
          {:else}
            <i class="fa-solid fa-language"></i>
          {/if}
          {m.admin_ugc_translate_confirm()}
        </button>
      </div>
    </div>
  </div>
  <form method="dialog" class="modal-backdrop">
    <button onclick={onclose} disabled={busy}>{m.close()}</button>
  </form>
</dialog>
