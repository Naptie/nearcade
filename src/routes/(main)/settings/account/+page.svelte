<script lang="ts">
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { base, resolve } from '$app/paths';
  import { page } from '$app/state';
  import { hasBoundEmail } from '$lib/auth/email';
  import {
    debugPasskey,
    formatPasskeyError,
    isPasskeyCancelledError,
    isWebAuthnSupported,
    signalUnknownPasskeyCredential
  } from '$lib/auth/passkey';
  import { m } from '$lib/paraglide/messages';
  import { formatDate, getProviders, getUserTypeLabel, pageTitle } from '$lib/utils';
  import { authClient } from '$lib/auth/client';
  import { toast, toastErrorWithCopy } from '$lib/notifications/toast.svelte';
  import ConfirmationModal from '$lib/components/ConfirmationModal.svelte';
  import InlineAlert from '$lib/components/InlineAlert.svelte';
  import ProviderCard from '$lib/components/ProviderCard.svelte';
  import { onMount } from 'svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  let showDeleteConfirm = $state(false);
  let showLeaveUniversityConfirm = $state(false);
  let showLeaveClubConfirm = $state(false);
  let showWeChatBindModal = $state(false);
  let leavingUniversityId = $state('');
  let leavingClubId = $state('');
  let isDeletingAccount = $state(false);
  let bindingProvider = $state<string | null>(null);
  let currentEmailIsBound = $derived(hasBoundEmail(data.userProfile?.email));

  // Passkey management state
  let passkeySupported = $state(false);
  let newPasskeyName = $state('');
  let isAddingPasskey = $state(false);
  let editingPasskeyId = $state<string | null>(null);
  let editingPasskeyName = $state('');
  let isRenamingPasskey = $state(false);
  let deletingPasskeyId = $state<string | null>(null);
  let showDeletePasskeyConfirm = $state(false);
  let passkeyToDelete = $state<(typeof data.passkeys)[number] | null>(null);

  onMount(() => {
    passkeySupported = isWebAuthnSupported();
  });

  const handleAddPasskey = async () => {
    if (isAddingPasskey || !passkeySupported) return;

    isAddingPasskey = true;
    const trimmedName = newPasskeyName.trim();
    debugPasskey('addPasskey:start', {
      origin: window.location.origin,
      passkeyRpId: page.data.passkeyRpId ?? null,
      hasCustomName: trimmedName.length > 0
    });
    try {
      const result = await authClient.passkey.addPasskey(
        trimmedName ? { name: trimmedName } : undefined
      );
      debugPasskey('addPasskey:result', {
        hasData: !!result?.data,
        error: result?.error ?? null,
        errorKeys: result?.error ? Object.keys(result.error) : [],
        credentialID: result?.data?.credentialID,
        deviceType: result?.data?.deviceType,
        backedUp: result?.data?.backedUp,
        aaguid: result?.data?.aaguid
      });
      if (result?.error) {
        if (isPasskeyCancelledError(result.error)) {
          return;
        }
        throw result.error;
      }

      newPasskeyName = '';
      toast(m.passkey_added(), { type: 'success' });
      await invalidateAll();
    } catch (error) {
      const errObj = error as { name?: unknown; code?: unknown; message?: unknown } | null;
      debugPasskey('addPasskey:catch', {
        name: errObj?.name,
        code: errObj?.code,
        message: errObj?.message,
        raw: String(error)
      });
      if (isPasskeyCancelledError(error)) {
        return;
      }
      console.error('Failed to add passkey:', error);
      toastErrorWithCopy(
        m.passkey_add_failed(),
        formatPasskeyError(error),
        'Failed to add passkey.'
      );
    } finally {
      isAddingPasskey = false;
    }
  };

  const startRenamePasskey = (passkey: (typeof data.passkeys)[number]) => {
    editingPasskeyId = passkey.id;
    editingPasskeyName = passkey.name ?? '';
  };

  const cancelRenamePasskey = () => {
    editingPasskeyId = null;
    editingPasskeyName = '';
  };

  const handleRenamePasskey = async (id: string) => {
    if (isRenamingPasskey) return;
    const trimmed = editingPasskeyName.trim();
    if (!trimmed) {
      toast(m.passkey_name_required(), { type: 'warning' });
      return;
    }

    isRenamingPasskey = true;
    try {
      const result = await authClient.passkey.updatePasskey({ id, name: trimmed });
      if (result?.error) {
        throw result.error;
      }

      cancelRenamePasskey();
      toast(m.passkey_renamed(), { type: 'success' });
      await invalidateAll();
    } catch (error) {
      console.error('Failed to rename passkey:', error);
      toastErrorWithCopy(
        m.passkey_rename_failed(),
        formatPasskeyError(error),
        'Failed to rename passkey.'
      );
    } finally {
      isRenamingPasskey = false;
    }
  };

  const confirmDeletePasskey = (passkey: (typeof data.passkeys)[number]) => {
    passkeyToDelete = passkey;
    showDeletePasskeyConfirm = true;
  };

  const handleDeletePasskey = async () => {
    if (!passkeyToDelete || deletingPasskeyId) return;

    const targetId = passkeyToDelete.id;
    const targetCredentialId = passkeyToDelete.credentialID;
    deletingPasskeyId = targetId;
    debugPasskey('deletePasskey:start', {
      targetId,
      targetCredentialId,
      passkeyRpId: page.data.passkeyRpId ?? null
    });
    try {
      const result = await authClient.passkey.deletePasskey({ id: targetId });
      debugPasskey('deletePasskey:result', {
        targetId,
        hasError: !!result?.error,
        error: result?.error ?? null
      });
      if (result?.error) {
        throw result.error;
      }

      passkeyToDelete = null;
      await signalUnknownPasskeyCredential(page.data.passkeyRpId, targetCredentialId);
      toast(m.passkey_deleted(), { type: 'success' });
      await invalidateAll();
    } catch (error) {
      console.error('Failed to delete passkey:', error);
      toastErrorWithCopy(
        m.passkey_delete_failed(),
        formatPasskeyError(error),
        'Failed to delete passkey.'
      );
    } finally {
      deletingPasskeyId = null;
    }
  };

  // Store WeChat bind result in local state to prevent it from disappearing when URL changes
  let wechatBindResult = $derived(data.wechatBindResult);

  const confirmLeaveUniversity = (universityId: string) => {
    leavingUniversityId = universityId;
    showLeaveUniversityConfirm = true;
  };

  const confirmLeaveClub = (clubId: string) => {
    leavingClubId = clubId;
    showLeaveClubConfirm = true;
  };

  // Handle binding a new platform via OAuth
  const handleBindPlatform = async (provider: string) => {
    if (bindingProvider) return;

    // Special handling for WeChat - show QR code modal
    if (provider === 'wechat') {
      showWeChatBindModal = true;
      return;
    }

    // For other providers, use OAuth sign-in flow (Better Auth will auto-link when logged in)
    bindingProvider = provider;
    try {
      const result = await authClient.oauth2.link({
        providerId: provider,
        callbackURL: page.url.pathname,
        errorCallbackURL: page.url.pathname
      });
      if (result.error) throw result.error;
    } catch (error) {
      console.error(`Failed to start ${provider} account linking:`, error);
      toastErrorWithCopy(
        m.oauth_link_failed({ provider: provider.toUpperCase() }),
        String(error),
        `Failed to start ${provider} account linking.`
      );
    } finally {
      bindingProvider = null;
    }
  };

  // Function to dismiss the WeChat bind alert
  const dismissWechatAlert = () => {
    wechatBindResult = null;
  };

  // Clean up the URL parameter after showing the result (but keep the alert visible)
  $effect(() => {
    if (data.wechatBindResult && page.url.searchParams.has('wechatToken')) {
      // Remove the wechatToken from URL without navigating (keeps history clean)
      const newUrl = new URL(page.url);
      newUrl.searchParams.delete('wechatToken');
      history.replaceState(history.state, '', newUrl.href);
    }
  });
</script>

<svelte:head>
  <title>{pageTitle(m.account_settings())}</title>
</svelte:head>

<div class="space-y-6 md:space-y-10 md:p-5">
  <div>
    <h1 class="text-2xl font-bold md:text-3xl">{m.account_settings()}</h1>
    <p class="text-base-content/70 mt-1">
      {m.manage_account_and_associations()}
    </p>
  </div>

  <!-- Account Information -->
  <div class="bg-base-200 mb-6 rounded-lg">
    <h2 class="mb-4 text-xl font-semibold">{m.account_information()}</h2>

    {#if data.userProfile}
      {@const profile = data.userProfile}
      <div class="grid gap-6 md:grid-cols-2">
        <!-- Profile Picture -->

        <div class="flex items-center gap-4">
          <div class="avatar">
            <div class="h-16 w-16 rounded-full">
              {#if profile.image}
                <img src={profile.image} alt={profile.name} />
              {:else}
                <div
                  class="bg-neutral text-neutral-content flex h-full w-full items-center justify-center text-2xl font-bold"
                >
                  {(profile.displayName ?? profile.name)?.charAt(0)?.toUpperCase() || '?'}
                </div>
              {/if}
            </div>
          </div>
          <div>
            <h3 class="font-medium">@{profile.name}</h3>
            {#if profile.email && !profile.email.endsWith('.nearcade')}
              <p class="text-base-content/60 truncate text-sm">{profile.email}</p>
            {/if}
            <p class="text-base-content/50 text-xs">{getUserTypeLabel(profile.userType)}</p>
          </div>
        </div>

        <!-- Account Details -->
        <div class="space-y-3">
          <div class="ss:flex-row flex flex-col justify-between">
            <span class="text-base-content/70">{m.user_id()}</span>
            <span class="font-mono text-sm">{profile.id}</span>
          </div>
          <div class="ss:flex-row flex flex-col justify-between">
            <span class="text-base-content/70">{m.account_created()}</span>
            <span>{formatDate(profile.joinedAt)}</span>
          </div>
          <div class="ss:flex-row flex flex-col justify-between">
            <span class="text-base-content/70">{m.last_active()}</span>
            <span>{formatDate(profile.lastActiveAt)}</span>
          </div>
        </div>
      </div>
    {/if}
  </div>

  <!-- University Association -->
  <div class="bg-base-200 mb-6 rounded-lg">
    <h2 class="mb-4 text-xl font-semibold">{m.university_associations()}</h2>

    {#if data.universities && data.universities.length > 0}
      <div class="space-y-3">
        {#each data.universities as university (university.id)}
          <div class="bg-base-100 flex items-center justify-between rounded-lg p-4">
            <a
              href={resolve('/(main)/universities/[id]', { id: university.slug || university.id })}
              class="group flex cursor-pointer items-center gap-3"
            >
              <div class="avatar {university.avatarUrl ? '' : 'avatar-placeholder'}">
                <div
                  class="h-10 w-10 rounded-full {university.avatarUrl
                    ? 'bg-white'
                    : 'bg-neutral text-neutral-content'}"
                >
                  {#if university.avatarUrl}
                    <img src={university.avatarUrl} alt={university.name} />
                  {:else}
                    <span class="text-base">{university.name?.charAt(0)?.toUpperCase() || '?'}</span
                    >
                  {/if}
                </div>
              </div>
              <div class="group-hover:text-accent transition-colors">
                <h3 class="font-medium">{university.name}</h3>
                <p class="text-sm opacity-60">
                  {m.joined_on({ date: formatDate(university.joinedAt) })}
                </p>
              </div>
            </a>
            <button
              class="btn btn-soft btn-error btn-sm"
              onclick={() => confirmLeaveUniversity(university.id)}
              aria-label={m.leave_university()}
            >
              <i class="fa-solid fa-sign-out-alt"></i>
              <span class="not-ss:hidden">{m.leave_university()}</span>
            </button>
          </div>
        {/each}
      </div>
    {:else}
      <div class="text-base-content/60 py-8 text-center">
        <i class="fa-solid fa-graduation-cap mb-2 text-2xl"></i>
        <p>{m.not_associated_with_university()}</p>
        <a href={resolve('/(main)/universities')} class="btn btn-primary btn-sm mt-2">
          <i class="fa-solid fa-search"></i>
          {m.find_universities()}
        </a>
      </div>
    {/if}
  </div>

  <!-- Club Memberships -->
  <div class="bg-base-200 mb-6 rounded-lg">
    <h2 class="mb-4 text-xl font-semibold">{m.club_associations()}</h2>

    {#if data.clubs && data.clubs.length > 0}
      <div class="space-y-3">
        {#each data.clubs as club (club.id)}
          <div class="bg-base-100 flex items-center justify-between rounded-lg p-4">
            <div class="flex items-center gap-3">
              <div class="avatar {club.avatarUrl ? '' : 'avatar-placeholder'}">
                <div
                  class="h-10 w-10 rounded-full {club.avatarUrl
                    ? ''
                    : 'bg-neutral text-neutral-content'}"
                >
                  {#if club.avatarUrl}
                    <img src={club.avatarUrl} alt={club.name} />
                  {:else}
                    <span class="text-base">{club.name?.charAt(0)?.toUpperCase() || '?'}</span>
                  {/if}
                </div>
              </div>
              <div>
                <h3 class="font-medium">
                  <a
                    href={resolve('/(main)/clubs/[id]', { id: club.id })}
                    class="hover:text-accent transition-colors"
                  >
                    {club.name}
                  </a>
                </h3>
                {#if club.university}
                  <a
                    href={resolve('/(main)/universities/[id]', {
                      id: club.university.slug || club.university.id
                    })}
                    class="hover:text-accent text-base-content/60 text-sm transition-colors"
                    >{club.university.name}</a
                  >
                {/if}
              </div>
            </div>
            <button
              class="btn btn-soft btn-error btn-sm"
              onclick={() => confirmLeaveClub(club.id)}
              aria-label={m.leave_club()}
            >
              <i class="fa-solid fa-sign-out-alt"></i>
              <span class="not-ss:hidden">{m.leave_club()}</span>
            </button>
          </div>
        {/each}
      </div>
    {:else}
      <div class="text-base-content/60 py-8 text-center">
        <i class="fa-solid fa-users mb-2 text-2xl"></i>
        <p>{m.not_member_of_any_clubs()}</p>
        <a href={resolve('/(main)/clubs')} class="btn btn-primary btn-sm mt-2">
          <i class="fa-solid fa-search"></i>
          {m.find_clubs()}
        </a>
      </div>
    {/if}
  </div>

  <!-- Linked Accounts -->
  <div class="bg-base-200 mb-6 rounded-lg">
    <h2 class="text-xl font-semibold">{m.linked_accounts()}</h2>
    <p class="text-base-content/70 mb-4 text-sm">{m.linked_accounts_description()}</p>

    <div
      class="bg-base-100 mb-4 flex flex-col gap-4 rounded-lg p-4 sm:flex-row sm:items-center sm:justify-between"
    >
      <div class="space-y-2">
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="font-medium">{m.email_settings_current()}</h3>
          {#if !currentEmailIsBound}
            <span class="badge badge-warning badge-sm badge-outline">{m.action_required()}</span>
          {:else if data.userProfile?.emailVerified}
            <span class="badge badge-success badge-sm badge-outline"
              >{m.email_settings_status_verified()}</span
            >
          {:else}
            <span class="badge badge-warning badge-sm badge-outline"
              >{m.pending_verification()}</span
            >
          {/if}
        </div>

        {#if currentEmailIsBound}
          <p class="text-base-content/70 text-sm break-all">{data.userProfile?.email}</p>
        {:else}
          <p class="text-base-content/70 text-sm">{m.email_update_required_for_binding()}</p>
        {/if}
      </div>

      <a
        href={resolve('/(main)/settings/email')}
        class="btn btn-sm"
        class:btn-primary={currentEmailIsBound}
        class:btn-soft={currentEmailIsBound}
        class:btn-warning={!currentEmailIsBound}
      >
        {m.update_email_address()}
      </a>
    </div>

    <!-- Currently Bound Accounts -->
    {#if data.boundProviders && data.boundProviders.length > 0}
      {@const boundProviders = getProviders({ bind: true }).filter((p) =>
        data.boundProviders.includes(p.id)
      )}
      <div class="space-y-1">
        <h3 class="text-base-content/70 text-sm font-medium">{m.bound_platforms()}</h3>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {#each boundProviders as provider (provider)}
            <ProviderCard
              {provider}
              variant="bound"
              disabled={boundProviders.length === 1}
              onclick={async () => {
                await authClient.unlinkAccount({ providerId: provider.id });
                await invalidateAll();
              }}
            />
          {/each}
        </div>
      </div>
    {/if}

    <!-- Available Providers to Bind -->
    {#if (data.availableProviders && data.availableProviders.length > 0) || data.canBindWechat}
      <div class="mt-4 space-y-1">
        <h3 class="text-base-content/70 text-sm font-medium">{m.available_to_bind()}</h3>
        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {#each getProviders( { bind: true } ).filter((p) => data.availableProviders.includes(p.id) || (data.canBindWechat && p.id === 'wechat')) || [] as provider (provider)}
            <ProviderCard
              {provider}
              variant="bind"
              busy={bindingProvider === provider.id}
              disabled={bindingProvider !== null}
              onclick={() => handleBindPlatform(provider.id)}
            />
          {/each}
        </div>
      </div>
    {/if}

    <!-- No accounts message -->
    {#if (!data.boundProviders || data.boundProviders.length === 0) && (!data.availableProviders || data.availableProviders.length === 0) && !data.canBindWechat}
      <div class="text-base-content/60 py-8 text-center">
        <i class="fa-solid fa-link mb-2 text-2xl"></i>
        <p>{m.no_linked_accounts()}</p>
      </div>
    {/if}
  </div>

  <!-- Passkeys -->
  <div class="bg-base-200 mb-6 rounded-lg">
    <h2 class="text-xl font-semibold">{m.passkeys()}</h2>
    <p class="text-base-content/70 mb-4 text-sm">{m.passkeys_description()}</p>

    {#if !passkeySupported}
      <InlineAlert type="warning" class="mb-4">{m.passkey_unsupported()}</InlineAlert>
    {/if}

    <form
      class="mb-4 flex flex-col gap-2 sm:flex-row"
      onsubmit={(event) => {
        event.preventDefault();
        handleAddPasskey();
      }}
    >
      <input
        type="text"
        class="input input-bordered w-full"
        bind:value={newPasskeyName}
        placeholder={m.passkey_name_placeholder()}
        maxlength={64}
        disabled={!passkeySupported || isAddingPasskey}
      />
      <button
        type="submit"
        class="btn btn-primary btn-soft"
        disabled={!passkeySupported || isAddingPasskey}
      >
        {#if isAddingPasskey}
          <span class="loading loading-spinner loading-xs"></span>
          {m.passkey_adding()}
        {:else}
          <i class="fa-solid fa-key"></i>
          {m.passkey_add()}
        {/if}
      </button>
    </form>

    {#if data.passkeys && data.passkeys.length > 0}
      <div class="space-y-3">
        {#each data.passkeys as passkey (passkey.id)}
          <div
            class="bg-base-100 flex flex-col gap-3 rounded-lg p-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div class="min-w-0 flex-1 space-y-1">
              {#if editingPasskeyId === passkey.id}
                <form
                  class="flex items-center gap-2"
                  onsubmit={(event) => {
                    event.preventDefault();
                    handleRenamePasskey(passkey.id);
                  }}
                >
                  <input
                    type="text"
                    class="input input-bordered input-sm w-full max-w-xs"
                    bind:value={editingPasskeyName}
                    maxlength={64}
                    disabled={isRenamingPasskey}
                  />
                  <button type="submit" class="btn btn-primary btn-sm" disabled={isRenamingPasskey}>
                    {m.confirm()}
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    onclick={cancelRenamePasskey}
                    disabled={isRenamingPasskey}
                  >
                    {m.cancel()}
                  </button>
                </form>
              {:else}
                <div class="flex flex-wrap items-center gap-2">
                  <i class="fa-solid fa-key text-primary"></i>
                  <span class="font-medium break-all">
                    {passkey.name || m.passkey_unnamed()}
                  </span>
                  <span class="badge badge-sm badge-ghost">
                    {passkey.deviceType === 'multiDevice'
                      ? m.passkey_device_multi()
                      : m.passkey_device_single()}
                  </span>
                </div>
                {#if passkey.createdAt}
                  <p class="text-base-content/60 text-xs">
                    {m.created_at()}: {formatDate(passkey.createdAt)}
                  </p>
                {/if}
              {/if}
            </div>

            {#if editingPasskeyId !== passkey.id}
              <div class="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  onclick={() => startRenamePasskey(passkey)}
                  aria-label={m.rename()}
                >
                  <i class="fa-solid fa-pen"></i>
                  <span class="not-ss:hidden">{m.rename()}</span>
                </button>
                <button
                  type="button"
                  class="btn btn-soft btn-error btn-sm"
                  onclick={() => confirmDeletePasskey(passkey)}
                  disabled={deletingPasskeyId === passkey.id}
                  aria-label={m.delete()}
                >
                  <i class="fa-solid fa-trash"></i>
                  <span class="not-ss:hidden">{m.delete()}</span>
                </button>
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {:else}
      <div class="text-base-content/60 bg-base-100 rounded-lg py-6 text-center text-sm">
        <i class="fa-solid fa-key mb-2 text-xl"></i>
        <p>{m.passkey_empty()}</p>
      </div>
    {/if}
  </div>

  <!-- Danger Zone -->
  <div class="bg-error/10 border-error/20 rounded-lg border p-4 sm:p-6">
    <h2 class="text-error mb-4 text-xl font-semibold">{m.danger_zone()}</h2>

    <div class="space-y-4">
      <div class="flex items-center justify-between gap-4">
        <div>
          <h3 class="text-error font-medium">{m.delete_account()}</h3>
          <p class="text-base-content/60 text-sm">{m.delete_account_warning()}</p>
        </div>
        <button class="btn btn-error btn-sm" onclick={() => (showDeleteConfirm = true)}>
          <i class="fa-solid fa-trash"></i>
          {m.delete_account()}
        </button>
      </div>
    </div>
  </div>
</div>

<!-- WeChat Bind Result Modal -->
{#if wechatBindResult}
  <div class="modal modal-open">
    <div class="modal-box text-center">
      <button
        class="btn btn-sm btn-circle btn-ghost absolute top-2 right-2"
        onclick={dismissWechatAlert}
        aria-label={m.close()}
      >
        <i class="fa-solid fa-xmark"></i>
      </button>
      <div class="py-4">
        <i
          class="fa-solid mb-4 text-5xl {wechatBindResult.success
            ? 'fa-check-circle text-success'
            : 'fa-exclamation-triangle text-error'}"
        ></i>
        <p class="text-lg font-bold">
          {#if wechatBindResult.message === 'wechat_bound_successfully'}
            {m.wechat_bound_successfully()}
          {:else if wechatBindResult.message === 'wechat_already_bound'}
            {m.wechat_already_bound()}
          {:else if wechatBindResult.message === 'wechat_token_invalid_or_expired'}
            {m.wechat_token_invalid_or_expired()}
          {:else}
            {m.wechat_bind_error()}
          {/if}
        </p>
      </div>
    </div>
  </div>
{/if}

<!-- Leave University Confirmation Modal -->
<div class="modal" class:modal-open={showLeaveUniversityConfirm}>
  <div class="modal-box">
    <h3 class="text-lg font-bold">{m.leave_university()}</h3>
    <p class="py-4">{m.confirm_leave_university()}</p>
    <div class="modal-action">
      <button
        class="btn btn-ghost"
        onclick={() => {
          showLeaveUniversityConfirm = false;
          leavingUniversityId = '';
        }}
      >
        {m.cancel()}
      </button>
      <form
        method="POST"
        action="?/leaveUniversity"
        use:enhance={() => {
          showLeaveUniversityConfirm = false;
          leavingUniversityId = '';
          return async ({ result, update }) => {
            if (result.type === 'success') {
              toast(m.left_university(), { type: 'success' });
              invalidateAll();
            } else {
              await update();
            }
          };
        }}
      >
        <input type="hidden" name="universityId" value={leavingUniversityId} />
        <button type="submit" class="btn btn-error btn-soft">
          {m.leave_university()}
        </button>
      </form>
    </div>
  </div>
</div>

<!-- Leave Club Confirmation Modal -->
<div class="modal" class:modal-open={showLeaveClubConfirm}>
  <div class="modal-box">
    <h3 class="text-lg font-bold">{m.leave_club()}</h3>
    <p class="py-4">{m.confirm_leave_club()}</p>
    <div class="modal-action">
      <button
        class="btn btn-ghost"
        onclick={() => {
          showLeaveClubConfirm = false;
          leavingClubId = '';
        }}
      >
        {m.cancel()}
      </button>
      <form
        method="POST"
        action="?/leaveClub"
        use:enhance={() => {
          showLeaveClubConfirm = false;
          leavingClubId = '';
          return async ({ result, update }) => {
            if (result.type === 'success') {
              toast(m.left_club(), { type: 'success' });
              invalidateAll();
            } else {
              await update();
            }
          };
        }}
      >
        <input type="hidden" name="clubId" value={leavingClubId} />
        <button type="submit" class="btn btn-error btn-soft">
          {m.leave_club()}
        </button>
      </form>
    </div>
  </div>
</div>

<!-- Delete Account Confirmation Modal -->
<div class="modal" class:modal-open={showDeleteConfirm}>
  <div class="modal-box">
    <h3 class="text-error text-lg font-bold">{m.delete_account()}</h3>
    <p class="py-4">{m.confirm_delete_account()}</p>
    <InlineAlert type="error" class="mb-4">{m.delete_account_irreversible()}</InlineAlert>
    <div class="modal-action">
      <button class="btn btn-ghost" onclick={() => (showDeleteConfirm = false)}>
        {m.cancel()}
      </button>
      <button
        class="btn btn-error btn-soft"
        class:btn-disabled={isDeletingAccount}
        onclick={() => {
          isDeletingAccount = true;
          const credentialIds = (data.passkeys ?? []).map((passkey) => passkey.credentialID);
          authClient.deleteUser().then(async () => {
            await Promise.allSettled(
              credentialIds.map((credentialId) =>
                signalUnknownPasskeyCredential(page.data.passkeyRpId, credentialId)
              )
            );
            isDeletingAccount = false;
            authClient.signOut().then(() => {
              location.href = resolve('/');
            });
          });
        }}
      >
        {#if isDeletingAccount}
          <span class="loading loading-spinner"></span>
        {:else}
          <i class="fa-solid fa-trash"></i>
        {/if}
        {m.delete_permanently()}
      </button>
    </div>
  </div>
</div>

<!-- WeChat Bind Modal -->
<div class="modal" class:modal-open={showWeChatBindModal}>
  <div class="modal-box">
    <h3 class="text-lg font-bold">{m.bind_wechat()}</h3>
    <div class="py-4">
      <p class="text-base-content/70 mb-4">{m.wechat_bind_instructions()}</p>

      <!-- QR Code Placeholder -->
      <img
        src="{base}/wechat-official-account.webp"
        alt={m.wechat_official_account_qr_code()}
        class="mx-auto h-48 w-48 rounded-lg"
      />

      <div class="mt-4 space-y-2 text-sm">
        <p class="flex items-start gap-2">
          <span
            class="bg-base-300 text-base-content flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs"
            >1</span
          >
          <span>{m.wechat_bind_step_1()}</span>
        </p>
        <p class="flex items-start gap-2">
          <span
            class="bg-base-300 text-base-content flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs"
            >2</span
          >
          <span>{m.wechat_bind_step_2()}</span>
        </p>
        <p class="flex items-start gap-2">
          <span
            class="bg-base-300 text-base-content flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs"
            >3</span
          >
          <span>{m.wechat_bind_step_3()}</span>
        </p>
      </div>
    </div>
    <div class="modal-action">
      <button class="btn btn-ghost" onclick={() => (showWeChatBindModal = false)}>
        {m.close()}
      </button>
    </div>
  </div>
</div>

<!-- Delete Passkey Confirmation Modal -->
<ConfirmationModal
  bind:isOpen={showDeletePasskeyConfirm}
  title={m.passkey_confirm_delete_title()}
  message={m.passkey_confirm_delete_message({
    name: passkeyToDelete?.name || m.passkey_unnamed()
  })}
  confirmText={m.delete()}
  onConfirm={handleDeletePasskey}
  onCancel={() => {
    passkeyToDelete = null;
  }}
/>
