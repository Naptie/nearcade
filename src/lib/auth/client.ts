import { createAuthClient } from 'better-auth/svelte';
import {
  genericOAuthClient,
  inferAdditionalFields,
  oneTimeTokenClient
} from 'better-auth/client/plugins';
import { apiKeyClient } from '@better-auth/api-key/client';
import { oauthProviderClient } from '@better-auth/oauth-provider/client';
import { passkeyClient } from '@better-auth/passkey/client';
import type { auth } from './index.server';

export const authClient = createAuthClient({
  basePath: '/api/auth',
  plugins: [
    apiKeyClient(),
    genericOAuthClient(),
    oauthProviderClient(),
    passkeyClient(),
    oneTimeTokenClient(),
    inferAdditionalFields<typeof auth>()
  ]
});
