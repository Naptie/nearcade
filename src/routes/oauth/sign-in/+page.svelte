<script lang="ts">
  import { m } from '$lib/paraglide/messages';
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
  import { base, resolve } from '$app/paths';
  import { getProviders, pageTitle } from '$lib/utils';
  import { toast, toastErrorWithCopy } from '$lib/notifications/toast.svelte';
  import { onMount } from 'svelte';

  // Preserve the OAuth query string so that after sign-in the plugin
  // can continue the authorization flow automatically.
  const callbackURL = $derived(withPostLoginMarker(page.url));

  let handoffCode = $state('');
  let redeemError = $state<string | null>(null);
  let isRedeemingCode = $state(false);
  let signingInProvider = $state<string | null>(null);
  let isSigningInPasskey = $state(false);
  let passkeySupported = $state(false);

  onMount(() => {
    passkeySupported = isWebAuthnSupported();
  });

  const handlePasskeySignIn = async () => {
    if (isSigningInPasskey || signingInProvider !== null) return;

    isSigningInPasskey = true;
    debugPasskey('signIn:start', {
      source: 'OAuthSignIn',
      origin: window.location.origin,
      passkeyRpId: page.data.passkeyRpId ?? null
    });
    try {
      const result = await authClient.signIn.passkey({ returnWebAuthnResponse: true });
      const webauthnResponse = 'webauthn' in result ? result.webauthn?.response : undefined;
      debugPasskey('signIn:result', {
        source: 'OAuthSignIn',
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

      window.location.assign(callbackURL);
    } catch (error) {
      const errObj = error as { name?: unknown; code?: unknown; message?: unknown } | null;
      debugPasskey('signIn:catch', {
        source: 'OAuthSignIn',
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
        const result = await authClient.signIn.oauth2({ providerId, callbackURL });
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
      handoffCode = '';
      window.location.reload();
    } catch (err) {
      console.error('Failed to redeem one-time code:', err);
      redeemError = m.sessions_code_invalid();
    } finally {
      isRedeemingCode = false;
    }
  };
</script>

<svelte:head>
  <title>{pageTitle(m.sign_in())}</title>
</svelte:head>

<div class="flex min-h-screen items-center justify-center p-4">
  <div class="card bg-base-100 w-full max-w-md shadow-xl">
    <div class="card-body">
      <h2 class="card-title justify-center text-xl font-bold">{m.sign_in()}</h2>
      <p class="text-base-content/60 mb-4 text-center text-sm">
        {m.oauth_sign_in_prompt()}
      </p>

      <div class="flex flex-col gap-3">
        {#each getProviders() as provider (provider.id)}
          <button
            type="button"
            onclick={() => handleProviderSignIn(provider.id)}
            disabled={signingInProvider !== null || isSigningInPasskey}
            aria-busy={signingInProvider === provider.id}
            class="btn btn-outline btn-t w-full items-center gap-2 py-5 {provider.class}"
          >
            {#if signingInProvider === provider.id}
              <i class="fa-solid fa-spinner fa-spin fa-lg"></i>
            {:else if provider.icon.startsWith('fa-')}
              <i class="fa-lg fa-brands {provider.icon}"></i>
            {:else}
              <img src="{base}/{provider.icon}" alt={provider.name} class="h-5 w-5 rounded-full" />
            {/if}
            <span>{m.sign_in_with({ provider: provider.name })}</span>
          </button>
        {/each}
      </div>

      {#if passkeySupported}
        <button
          type="button"
          onclick={handlePasskeySignIn}
          disabled={signingInProvider !== null || isSigningInPasskey}
          aria-busy={isSigningInPasskey}
          class="btn btn-outline btn-primary btn-t mt-3 w-full items-center gap-2 py-5"
        >
          {#if isSigningInPasskey}
            <i class="fa-solid fa-spinner fa-spin fa-lg"></i>
          {:else}
            <i class="fa-solid fa-key fa-lg"></i>
          {/if}
          <span>{m.sign_in_with_passkey()}</span>
        </button>
      {/if}

      <div class="divider my-2">{m.or()}</div>

      <div class="space-y-3 text-left">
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
        {#if redeemError}
          <div class="alert alert-error py-2 text-sm">
            <i class="fa-solid fa-triangle-exclamation"></i>
            <span>{redeemError}</span>
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .btn-t {
    transition-property:
      color, background-color, border-color, box-shadow, --tw-gradient-from, --tw-gradient-via,
      --tw-gradient-to;
    transition-timing-function: cubic-bezier(0, 0, 0.2, 1);
    transition-duration: 300ms;
  }
</style>
