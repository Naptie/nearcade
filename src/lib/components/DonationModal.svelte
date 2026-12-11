<script lang="ts">
  import { m } from '$lib/paraglide/messages';
  import { portal } from '$lib/actions/portal';
  import { base } from '$app/paths';

  let { isOpen, visitCount, onClose, onDismiss } = $props();

  const DISMISS_DURATION_DAYS = 30;
</script>

<svelte:window
  onkeydown={(event) => {
    if (isOpen && event.key === 'Escape') {
      onClose();
    }
  }}
/>

<div
  use:portal
  class="modal z-1100"
  class:modal-open={isOpen}
  role="dialog"
  aria-modal="true"
  aria-labelledby="donation-modal-title"
>
  <div class="modal-box relative max-h-[90vh] max-w-xl">
    <button
      class="btn btn-sm btn-circle btn-ghost absolute top-2 right-2"
      onclick={onClose}
      aria-label={m.close_modal()}
    >
      <i class="fa-solid fa-xmark fa-lg"></i>
    </button>

    <div class="text-center">
      <h3 id="donation-modal-title" class="mb-4 text-lg font-bold">{m.donate()}</h3>

      <p class="mb-6 text-sm opacity-75">
        {m.donate_description({ appName: m.app_name(), count: visitCount })}
      </p>

      <div class="mb-6 flex justify-center">
        <img
          src="{base}/donate-wechat.webp"
          alt={m.wechat_donation_qr()}
          class="max-h-[50vh] rounded-xl object-contain shadow-lg"
        />
      </div>

      <div class="flex flex-col gap-2">
        <button class="btn btn-ghost btn-sm" onclick={() => onDismiss(DISMISS_DURATION_DAYS)}>
          {m.dismiss_in({ count: DISMISS_DURATION_DAYS })}
        </button>
      </div>
    </div>
  </div>
  <button type="button" class="modal-backdrop" onclick={onClose}>
    {m.close()}
  </button>
</div>
