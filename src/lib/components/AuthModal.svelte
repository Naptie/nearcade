<script lang="ts">
  import { m } from '$lib/paraglide/messages';
  import FancyButton from './FancyButton.svelte';
  import { page } from '$app/state';
  import { authClient } from '$lib/auth/client';
  import { withPostLoginMarker } from '$lib/auth/email';
  import {
    debugPasskey,
    formatPasskeyError,
    isPasskeyCancelledError,
    isPasskeyNotFoundError,
    isWebAuthnSupported,
    signalUnknownPasskeyCredential
  } from '$lib/auth/passkey';
  import { resolve, base } from '$app/paths';
  import { getDisplayName, isAdminOrModerator, getProviders, userRouteId } from '$lib/utils';
  import { toast, toastErrorWithCopy } from '$lib/notifications/toast.svelte';
  import { onMount } from 'svelte';
  import type { AuthSession } from '$lib/auth/types';

  interface Props {
    size?: string;
    class?: string;
    btnCls?: string;
  }

  let { size = 'lg', class: klass = '', btnCls }: Props = $props();

  let session = $derived(page.data.session as AuthSession | null);
  let open = $state(false);
  let dialogElement: HTMLDialogElement | undefined = $state(undefined);
  let handoffCode = $state('');
  let redeemError = $state<string | null>(null);
  let isRedeemingCode = $state(false);
  let signingInProvider = $state<string | null>(null);
  let isSigningInPasskey = $state(false);
  let passkeySupported = $state(false);

  // Close modal when clicking backdrop
  const handleDialogClick = (event: MouseEvent) => {
    if (event.target === dialogElement) {
      dialogElement.close();
    }
  };

  // Close modal on Escape key
  const handleKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      dialogElement?.close();
    }
  };

  const login = () => {
    dialogElement?.showModal();
  };

  const handleProviderSignIn = async (providerId: string) => {
    if (signingInProvider) return;

    signingInProvider = providerId;

    try {
      if (providerId === 'qq') {
        const marker = crypto.randomUUID();
        sessionStorage.setItem('nearcade-browser-marker', marker);
        const result = await authClient.signIn.oauth2({
          providerId: 'qq',
          callbackURL: `${resolve('/auth/handoff')}?marker=${marker}`
        });
        if (result.error) throw result.error;
      } else {
        const result = await authClient.signIn.oauth2({
          providerId,
          callbackURL: withPostLoginMarker(page.url)
        });
        if (result.error) throw result.error;
      }
    } catch (error) {
      console.error(`Failed to start ${providerId} sign-in:`, error);
      toastErrorWithCopy(
        m.oauth_sign_in_failed({ provider: providerId.toUpperCase() }),
        String(error),
        `Failed to start ${providerId} sign-in.`
      );
    } finally {
      signingInProvider = null;
    }
  };

  const redeemOneTimeCode = async () => {
    const token = handoffCode.trim();
    if (!token) {
      redeemError = m.sessions_code_required();
      return;
    }

    isRedeemingCode = true;
    redeemError = null;

    try {
      await authClient.oneTimeToken.verify({ token });
      dialogElement?.close();
      handoffCode = '';
      window.location.reload();
    } catch (err) {
      console.error('Failed to redeem one-time code:', err);
      redeemError = m.sessions_code_invalid();
    } finally {
      isRedeemingCode = false;
    }
  };

  const handlePasskeySignIn = async () => {
    if (isSigningInPasskey || signingInProvider !== null) return;

    isSigningInPasskey = true;
    debugPasskey('signIn:start', {
      source: 'AuthModal',
      origin: window.location.origin,
      passkeyRpId: page.data.passkeyRpId ?? null
    });
    try {
      const result = await authClient.signIn.passkey({ returnWebAuthnResponse: true });
      const webauthnResponse = 'webauthn' in result ? result.webauthn?.response : undefined;
      debugPasskey('signIn:result', {
        source: 'AuthModal',
        hasData: !!result.data,
        error: result.error ?? null,
        errorKeys: result.error ? Object.keys(result.error) : [],
        hasWebauthn: 'webauthn' in result,
        webauthnId: webauthnResponse?.id,
        webauthnRawId: webauthnResponse?.rawId,
        isCancelled: result.error ? isPasskeyCancelledError(result.error) : false,
        isNotFound: result.error ? isPasskeyNotFoundError(result.error) : false
      });
      if (result.error) {
        if (isPasskeyCancelledError(result.error)) {
          return;
        }
        if (isPasskeyNotFoundError(result.error)) {
          const credentialId = webauthnResponse?.id;
          await signalUnknownPasskeyCredential(page.data.passkeyRpId, credentialId);
          toast(m.passkey_not_found_error(), { type: 'error' });
          return;
        }
        throw result.error;
      }

      dialogElement?.close();
      window.location.assign(withPostLoginMarker(page.url));
    } catch (error) {
      const errObj = error as { name?: unknown; code?: unknown; message?: unknown } | null;
      debugPasskey('signIn:catch', {
        source: 'AuthModal',
        name: errObj?.name,
        code: errObj?.code,
        message: errObj?.message,
        raw: String(error)
      });
      if (isPasskeyCancelledError(error)) {
        return;
      }
      console.error('Failed to sign in with passkey:', error);
      toastErrorWithCopy(
        m.passkey_sign_in_failed(),
        formatPasskeyError(error),
        'Failed to sign in with passkey.'
      );
    } finally {
      isSigningInPasskey = false;
    }
  };

  onMount(() => {
    passkeySupported = isWebAuthnSupported();
    window.addEventListener('nearcade-login', login);

    return () => {
      window.removeEventListener('nearcade-login', login);
    };
  });

  $effect(() => {
    if (page.url.searchParams.get('login') === '1') {
      login();
    }
  });
</script>

{#if !session || !session.user}
  <FancyButton
    callback={() => {
      dialogElement?.showModal();
    }}
    class="fa-solid fa-user fa-{size} {klass}"
    {btnCls}
    text={m.sign_in()}
    stayExpandedOnWideScreens
  />

  <dialog
    bind:this={dialogElement}
    class="modal"
    onclick={handleDialogClick}
    onkeydown={handleKeydown}
  >
    <div class="text-base-content modal-box relative max-h-[90vh] max-w-176">
      <button
        class="btn btn-sm btn-circle btn-ghost absolute top-2 right-2"
        onclick={() => {
          dialogElement?.close();
        }}
        aria-label={m.close_modal()}
      >
        <i class="fa-solid fa-xmark fa-lg"></i>
      </button>

      <div class="text-center">
        <h3 class="mb-4 text-lg font-bold">{m.sign_in()}</h3>
        <div class="ss:gap-4 ss:px-4 grid grid-cols-2 gap-2">
          {#if passkeySupported}
            <button
              type="button"
              onclick={handlePasskeySignIn}
              disabled={signingInProvider !== null || isSigningInPasskey}
              aria-busy={isSigningInPasskey}
              class="btn btn-outline btn-t w-full items-center gap-2 py-5 hover:bg-black hover:text-white sm:px-6 dark:hover:bg-white dark:hover:text-black"
            >
              {#if isSigningInPasskey}
                <span class="loading loading-spinner"></span>
              {:else}
                <i class="fa-solid fa-key fa-lg"></i>
              {/if}
              <span class="not-sm:hidden">{m.sign_in_with_passkey()}</span>
              <span class="not-2xs:hidden sm:hidden">{m.passkey()}</span>
            </button>
          {/if}
          {#each getProviders() as provider (provider.id)}
            <button
              type="button"
              onclick={() => handleProviderSignIn(provider.id)}
              disabled={signingInProvider !== null || isSigningInPasskey}
              aria-busy={signingInProvider === provider.id}
              class="btn btn-outline not-2xs:btn-circle btn-t w-full items-center gap-2 py-5 sm:px-6 {provider.class}"
            >
              {#if signingInProvider === provider.id}
                <span class="loading loading-spinner"></span>
              {:else if provider.icon.startsWith('fa-')}
                <i class="fa-brands fa-lg {provider.icon}"></i>
              {:else}
                <img
                  src="{base}/{provider.icon}"
                  alt={provider.name}
                  class="h-5 w-5 rounded-full"
                />
              {/if}
              <span class="not-sm:hidden">{m.sign_in_with({ provider: provider.name })}</span>
              <span class="not-2xs:hidden sm:hidden">{provider.name}</span>
            </button>
          {/each}
        </div>

        <div class="divider my-6">{m.or()}</div>

        <div class="space-y-3 px-4 text-left">
          <div>
            <div class="flex items-center gap-2">
              <input
                id="handoff-code-input"
                class="input input-bordered w-full font-mono"
                bind:value={handoffCode}
                placeholder={m.sessions_code_label()}
                autocomplete="one-time-code"
                spellcheck="false"
                onkeydown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    redeemOneTimeCode();
                  }
                }}
              />
              <button
                type="button"
                class="btn btn-primary btn-soft btn-circle"
                onclick={redeemOneTimeCode}
                disabled={isRedeemingCode}
                title={m.sessions_code_submit()}
              >
                <i class="fa-solid fa-arrow-right-to-bracket"></i>
              </button>
            </div>
          </div>
          {#if redeemError}
            <div class="alert alert-error py-2 text-sm">
              <i class="fa-solid fa-triangle-exclamation"></i>
              <span>{redeemError}</span>
            </div>
          {/if}
        </div>
      </div>
    </div>
  </dialog>
{:else}
  {@const navigationCounts = page.data.navigationCounts}
  {@const pendingJoinRequests = navigationCounts?.pendingJoinRequests ?? 0}
  {@const unreadNotifications = navigationCounts?.unreadNotifications ?? 0}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    class="dropdown dropdown-end"
    tabindex="0"
    onblur={(event: FocusEvent) => {
      // Only close if focus moves outside the dropdown
      if (!(event.currentTarget as Node)?.contains(event.relatedTarget as Node)) {
        open = false;
      }
    }}
  >
    <div class="indicator group">
      {#if pendingJoinRequests && pendingJoinRequests > 0}
        <span
          class="indicator-item status status-warning top-1.5 right-1.5 z-10 transition-opacity group-hover:opacity-0"
        ></span>
      {:else if unreadNotifications > 0}
        <span
          class="indicator-item status status-success top-1.5 right-1.5 z-10 transition-opacity group-hover:opacity-0"
        ></span>
      {/if}
      <FancyButton
        class="rounded-full {klass}"
        image={session.user?.image || ''}
        text={getDisplayName(session.user)}
        callback={() => {
          open = !open;
        }}
        stayExpandedOnWideScreens
      />
    </div>
    {#if open}
      <ul
        class="text-base-content dropdown-content menu bg-base-200 rounded-box z-1 min-w-40 p-2 shadow-lg"
      >
        <li>
          <a
            href={resolve('/(main)/users/[id]', { id: userRouteId(session.user) })}
            class="flex items-center gap-2"
          >
            <i class="fa-solid fa-user"></i>
            {m.my_profile()}
          </a>
          {#if isAdminOrModerator(session.user)}
            <a href={resolve('/admin')} class="group flex items-center justify-between gap-2">
              <div class="flex items-center gap-2">
                <i class="fa-solid fa-shield-halved"></i>
                {m.admin_panel()}
              </div>
              {#if pendingJoinRequests && pendingJoinRequests > 0}
                <span
                  class="badge badge-sm dark:not-group-hover:badge-soft badge-warning transition-colors"
                >
                  {pendingJoinRequests}
                </span>
              {/if}
            </a>
          {/if}
          <a
            href={resolve('/(main)/notifications')}
            class="group flex items-center justify-between gap-2"
          >
            <div class="flex items-center gap-2">
              <i class="fa-solid fa-bell"></i>
              {m.notifications()}
            </div>
            {#if unreadNotifications > 0}
              <span
                class="badge badge-sm dark:not-group-hover:badge-soft badge-primary transition-colors"
              >
                {unreadNotifications}
              </span>
            {/if}
          </a>
          <a href={resolve('/(main)/settings')} class="flex items-center gap-2">
            <i class="fa-solid fa-gear"></i>
            {m.settings()}
          </a>
          <button
            class="inline-flex items-center gap-2"
            onclick={async () => {
              await authClient.signOut();
              open = false;
              window.location.reload();
            }}
          >
            <i class="fa-solid fa-arrow-right-from-bracket"></i>
            {m.sign_out()}
          </button>
        </li>
      </ul>
    {/if}
  </div>
{/if}

<style>
  .btn-t {
    transition-property:
      color, background-color, border-color, box-shadow, --tw-gradient-from, --tw-gradient-via,
      --tw-gradient-to;
    transition-timing-function: cubic-bezier(0, 0, 0.2, 1);
    transition-duration: 0.2s;
  }
</style>
