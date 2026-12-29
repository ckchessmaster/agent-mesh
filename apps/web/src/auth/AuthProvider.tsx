import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { User, UserManager, WebStorageStateStore } from 'oidc-client-ts';
import { KeyRound, LogIn, RotateCcw, ShieldCheck, AlertCircle } from 'lucide-react';
import { apiClient, ApiError } from '../api/client';
import type { AuthenticatedUser, PublicAuthConfig } from '../api/types';

const API_KEY_STORAGE = 'agentmesh-static-api-key';

export function buildOidcUserManagerSettings(
  cfg: Pick<PublicAuthConfig, 'oidcAuthority' | 'oidcClientId'>,
  origin: string,
  userStore?: WebStorageStateStore,
) {
  const redirectUri = `${origin}/auth/callback`;
  return {
    authority: cfg.oidcAuthority!,
    client_id: cfg.oidcClientId!,
    redirect_uri: redirectUri,
    silent_redirect_uri: redirectUri,
    post_logout_redirect_uri: origin,
    response_type: 'code',
    scope: 'openid profile email offline_access',
    automaticSilentRenew: true,
    ...(userStore ? { userStore } : {}),
  };
}

export function isOidcCallbackLocation(pathname: string, search: string): boolean {
  const params = new URLSearchParams(search);
  return (
    (pathname === '/auth/callback' || params.has('code') || params.has('error')) &&
    params.has('state')
  );
}

/**
 * Decides whether a fresh/valid OIDC login should be PRESERVED (kept in
 * storage + token state, with a manual retry offered) instead of wiped when
 * `/api/auth/me` verification fails. Only a `429` (server rate-limiting) while
 * holding a real access token qualifies; `401` and every other failure still
 * require discarding the login and signing in again.
 */
export function shouldPreserveOidcLogin(err: unknown, hasAccessToken: boolean): boolean {
  return hasAccessToken && err instanceof ApiError && err.status === 429;
}

/**
 * Computes the pending OIDC retry state after a failed refresh attempt: only
 * a `429` (server rate-limiting) keeps a manual-retry notice alive; every
 * other failure returns `null` so a STALE 429 notice can never linger and
 * later suppress a genuine session wipe (or leave a dead Retry button).
 */
export function pendingRetryFromRefreshFailure(err: unknown): PendingOidcRetry | null {
  if (err instanceof ApiError && err.status === 429) {
    return { retryAfterSec: err.retryAfterSec, startedAtMs: Date.now() };
  }
  return null;
}

/**
 * Decides whether a failed OIDC refresh should wipe the session. A refresh
 * that failed while rate-limiting (pendingOidcRetry live) preserves the login
 * for the manual Retry button; only genuine (non-429) failures clear it.
 */
export function shouldClearSessionAfterRefreshFailure(
  refreshed: boolean,
  pendingRetry: PendingOidcRetry | null,
): boolean {
  return !refreshed && !pendingRetry;
}

/**
 * Picks the token to preserve when a bootstrap refresh failed while
 * rate-limiting (429). `refreshOidcSession` may already have stored a freshly
 * renewed token via `signinSilent()` before its verification `getMe` call hit
 * the 429, so the current token (if any) MUST win over the pre-refresh stored
 * snapshot — otherwise the Retry button would send the old (possibly expired
 * or server-rejected) token and trigger a 401 wipe of the preserved login.
 */
export function preservedOidcTokenAfterRefreshFailure(
  refreshedToken: string | null,
  storedToken: string | null,
): string | null {
  return refreshedToken || storedToken;
}

export function oidcUserToAuthenticatedUser(oidcUser: {
  profile: Pick<User['profile'], 'sub' | 'name' | 'preferred_username' | 'email'>;
}): AuthenticatedUser {
  return {
    subject: oidcUser.profile.sub,
    authMethod: 'oidc_jwt',
    name: oidcUser.profile.name ?? oidcUser.profile.preferred_username,
    email: oidcUser.profile.email,
  };
}

/**
 * Set when a fresh OIDC login (or an existing stored session) could not be
 * verified because the server answered `/api/auth/me` with `429`. The OIDC
 * user is preserved in storage and the sign-in screen offers a manual retry.
 */
export interface PendingOidcRetry {
  /** Seconds until the server's rate-limit window resets, when known. */
  retryAfterSec?: number;
  /** `Date.now()` when the retry notice was raised (drives the countdown). */
  startedAtMs: number;
}

export interface AuthContextValue {
  ready: boolean;
  authenticated: boolean;
  config: PublicAuthConfig | null;
  user: AuthenticatedUser | null;
  token: string | null;
  authError: string | null;
  pendingOidcRetry: PendingOidcRetry | null;
  signInOidc: () => Promise<void>;
  signInWithApiKey: (apiKey: string) => Promise<void>;
  signOut: () => Promise<void>;
  /**
   * Returns a usable access token, refreshing the OIDC session first when the
   * current token is expired/near expiry (or is the token the server just
   * rejected via `failedToken`). Concurrent callers share a single in-flight
   * refresh. Returns `null` when no token is available (refresh failed).
   */
  ensureFreshToken: (options?: { failedToken?: string | null }) => Promise<string | null>;
  /** Re-runs `/api/auth/me` with the preserved OIDC token after a 429. */
  retryOidcVerification: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>');
  }
  return ctx;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [config, setConfig] = useState<PublicAuthConfig | null>(null);
  const [user, setUser] = useState<AuthenticatedUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [pendingOidcRetry, setPendingOidcRetry] = useState<PendingOidcRetry | null>(null);
  const pendingOidcRetryRef = useRef<PendingOidcRetry | null>(null);
  const tokenRef = useRef<string | null>(null);
  const userRef = useRef<AuthenticatedUser | null>(null);
  const userManagerRef = useRef<UserManager | null>(null);
  const silentRenewInFlightRef = useRef<Promise<boolean> | null>(null);

  const setActiveToken = useCallback((nextToken: string | null) => {
    tokenRef.current = nextToken;
    setToken(nextToken);
    apiClient.setTokenProvider(() => tokenRef.current);
  }, []);

  const setActiveUser = useCallback((nextUser: AuthenticatedUser | null) => {
    userRef.current = nextUser;
    setUser(nextUser);
  }, []);

  const applyPendingOidcRetry = useCallback((next: PendingOidcRetry | null) => {
    pendingOidcRetryRef.current = next;
    setPendingOidcRetry(next);
  }, []);

  const clearAuthSession = useCallback(
    async (errorMessage: string | null) => {
      window.localStorage.removeItem(API_KEY_STORAGE);
      const manager = userManagerRef.current;
      setActiveToken(null);
      setActiveUser(null);
      // The session is gone: a leftover pending retry would render a dead
      // "Retry connection" button on the sign-in screen.
      applyPendingOidcRetry(null);
      setAuthError(errorMessage);
      if (manager) {
        await manager.removeUser().catch(() => {});
      }
    },
    [applyPendingOidcRetry, setActiveToken, setActiveUser],
  );

  const refreshOidcSession = useCallback(
    async (manager: UserManager, failedToken?: string | null): Promise<boolean> => {
      if (!silentRenewInFlightRef.current) {
        silentRenewInFlightRef.current = (async () => {
          try {
            // If automaticSilentRenew already refreshed the stored user, adopt it without
            // issuing a competing refresh_token request (which would fail under rotation).
            // Never adopt the token the server just rejected with 401 (`failedToken`),
            // or we would immediately re-send it and burn another auth-fail.
            const existing = await manager.getUser();
            if (
              existing &&
              !existing.expired &&
              existing.access_token &&
              existing.access_token !== tokenRef.current &&
              existing.access_token !== failedToken
            ) {
              setActiveToken(existing.access_token);
              const me = await apiClient.getMe({ skipAuthRecovery: true });
              if (me.user) {
                applyPendingOidcRetry(null);
                setActiveUser(me.user);
                return true;
              }
            }

            const renewed = await manager.signinSilent();
            if (!renewed?.access_token) {
              applyPendingOidcRetry(null);
              return false;
            }
            setActiveToken(renewed.access_token);
            const me = await apiClient.getMe({ skipAuthRecovery: true });
            if (!me.user) {
              applyPendingOidcRetry(null);
              return false;
            }
            applyPendingOidcRetry(null);
            setActiveUser(me.user);
            return true;
          } catch (err) {
            // Only a 429 keeps (or raises) the manual-retry notice; any other
            // failure clears a stale one so it can never suppress a later
            // genuine session wipe or leave a dead Retry button behind.
            const nextPending = pendingRetryFromRefreshFailure(err);
            applyPendingOidcRetry(nextPending);
            if (nextPending) {
              // The server is rate-limiting, not rejecting an expired session:
              // keep the stored OIDC user/token intact and offer a manual retry
              // instead of wiping the login.
              setAuthError(
                'Signed in with Authentik, but the server is temporarily rate-limiting requests. Wait a moment and retry.',
              );
            }
            return false;
          } finally {
            silentRenewInFlightRef.current = null;
          }
        })();
      }
      return silentRenewInFlightRef.current;
    },
    [applyPendingOidcRetry, setActiveToken, setActiveUser],
  );

  const ensureFreshToken = useCallback(
    async (options?: { failedToken?: string | null }): Promise<string | null> => {
      const manager = userManagerRef.current;
      const currentUser = userRef.current;
      // Dev bypass and static API key sessions have no expiring token to refresh.
      if (!manager || !currentUser || currentUser.authMethod !== 'oidc_jwt') {
        return tokenRef.current;
      }
      const stored = await manager.getUser().catch(() => null);
      if (
        stored &&
        !stored.expired &&
        stored.access_token &&
        (stored.expires_in ?? 0) > 60 &&
        stored.access_token !== options?.failedToken
      ) {
        setActiveToken(stored.access_token);
        return stored.access_token;
      }
      // Single-flight: concurrent wake listeners share one refresh attempt.
      const renewed = await refreshOidcSession(manager, options?.failedToken);
      if (!renewed) return null;
      return tokenRef.current;
    },
    [refreshOidcSession, setActiveToken],
  );

  useEffect(() => {
    apiClient.setTokenProvider(() => tokenRef.current);
  }, []);

  useEffect(() => {
    apiClient.setUnauthorizedHandler(async () => {
      const currentUser = userRef.current;
      if (!currentUser) {
        return false;
      }

      if (currentUser.authMethod === 'oidc_jwt' && userManagerRef.current) {
        const renewed = await refreshOidcSession(userManagerRef.current);
        if (renewed) {
          return true;
        }
        if (shouldClearSessionAfterRefreshFailure(renewed, pendingOidcRetryRef.current)) {
          await clearAuthSession('Your session has expired. Please sign in again.');
        }
        // Otherwise the refresh failed while rate-limiting (429): the login is
        // preserved for the manual Retry button instead of being wiped.
        return false;
      }

      if (currentUser.authMethod === 'static_api_key') {
        await clearAuthSession('Your API key is no longer valid. Please sign in again.');
        return false;
      }

      const latestCfg = await apiClient.getAuthConfig().catch(() => null);
      if (latestCfg) {
        setConfig(latestCfg);
      }
      await clearAuthSession('Authentication is required. Please sign in.');
      return false;
    });

    return () => {
      apiClient.setUnauthorizedHandler(null);
    };
  }, [applyPendingOidcRetry, clearAuthSession, refreshOidcSession]);

  useEffect(() => {
    let cancelled = false;
    let detachEvents: (() => void) | null = null;

    const bootstrap = async () => {
      try {
        const cfg = await apiClient.getAuthConfig();
        if (cancelled) return;
        setConfig(cfg);

        // Seamless dev bypass when auth is disabled
        if (cfg.devBypass || !cfg.authEnabled) {
          setActiveToken(null);
          setActiveUser({
            subject: 'dev-local',
            authMethod: 'dev_bypass',
            name: 'Local Developer',
          });
          setReady(true);
          return;
        }

        // Initialize OIDC PKCE UserManager if configured
        if (cfg.oidcEnabled && cfg.oidcAuthority && cfg.oidcClientId) {
          const manager = new UserManager(
            buildOidcUserManagerSettings(
              cfg,
              window.location.origin,
              new WebStorageStateStore({ store: window.localStorage }),
            ),
          );
          userManagerRef.current = manager;

          // When running inside a silent-renew iframe, complete the silent callback immediately.
          if (
            isOidcCallbackLocation(window.location.pathname, window.location.search) &&
            window.self !== window.top
          ) {
            await manager.signinSilentCallback().catch(() => {});
            return;
          }

          const onUserLoaded = (loadedUser: User) => {
            if (!cancelled && loadedUser.access_token) {
              setActiveToken(loadedUser.access_token);
            }
          };

          const onAccessTokenExpired = () => {
            if (cancelled) return;
            void refreshOidcSession(manager).then((ok) => {
              if (
                !cancelled &&
                userRef.current?.authMethod === 'oidc_jwt' &&
                shouldClearSessionAfterRefreshFailure(ok, pendingOidcRetryRef.current)
              ) {
                void clearAuthSession('Your session has expired. Please sign in again.');
              }
              // A 429 failure keeps the login alive for the manual Retry
              // button instead of wiping it out from under the user.
            });
          };

          const onSilentRenewError = () => {
            if (cancelled) return;
            void manager.getUser().then((storedUser) => {
              if (
                !cancelled &&
                // Never wipe while a 429 rate-limit notice is live: the renew
                // failure may be the lockout, not an expired session.
                !pendingOidcRetryRef.current &&
                (!storedUser || storedUser.expired) &&
                userRef.current?.authMethod === 'oidc_jwt'
              ) {
                void clearAuthSession('Your session has expired. Please sign in again.');
              }
            });
          };

          const onUserSignedOut = () => {
            if (!cancelled && userRef.current?.authMethod === 'oidc_jwt') {
              void clearAuthSession('You were signed out. Please sign in again.');
            }
          };

          const onUserUnloaded = () => {
            if (!cancelled && userRef.current?.authMethod === 'oidc_jwt') {
              setActiveToken(null);
              setActiveUser(null);
            }
          };

          const onVisibilityChange = () => {
            if (
              cancelled ||
              document.visibilityState !== 'visible' ||
              userRef.current?.authMethod !== 'oidc_jwt'
            ) {
              return;
            }
            void manager.getUser().then((storedUser) => {
              if (cancelled || !storedUser) return;
              if (storedUser.expired || (storedUser.expires_in ?? 0) <= 60) {
                void refreshOidcSession(manager).then((ok) => {
                  if (
                    !cancelled &&
                    storedUser.expired &&
                    userRef.current?.authMethod === 'oidc_jwt' &&
                    shouldClearSessionAfterRefreshFailure(ok, pendingOidcRetryRef.current)
                  ) {
                    void clearAuthSession('Your session has expired. Please sign in again.');
                  }
                });
              }
            });
          };

          manager.events.addUserLoaded(onUserLoaded);
          manager.events.addAccessTokenExpired(onAccessTokenExpired);
          manager.events.addSilentRenewError(onSilentRenewError);
          manager.events.addUserSignedOut(onUserSignedOut);
          manager.events.addUserUnloaded(onUserUnloaded);
          document.addEventListener('visibilitychange', onVisibilityChange);
          detachEvents = () => {
            manager.events.removeUserLoaded(onUserLoaded);
            manager.events.removeAccessTokenExpired(onAccessTokenExpired);
            manager.events.removeSilentRenewError(onSilentRenewError);
            manager.events.removeUserSignedOut(onUserSignedOut);
            manager.events.removeUserUnloaded(onUserUnloaded);
            document.removeEventListener('visibilitychange', onVisibilityChange);
          };

          // Handle top-level OIDC PKCE callback redirect
          if (isOidcCallbackLocation(window.location.pathname, window.location.search)) {
            let oidcUser: User | null = null;
            try {
              oidcUser = await manager.signinRedirectCallback();
              window.history.replaceState({}, document.title, '/');
              if (!cancelled && oidcUser?.access_token) {
                setActiveToken(oidcUser.access_token);
                const me = await apiClient.getMe({ skipAuthRecovery: true });
                if (!cancelled && me.user) {
                  setActiveUser(me.user);
                  applyPendingOidcRetry(null);
                  setReady(true);
                  return;
                }
                throw new ApiError(
                  401,
                  'Sign-in succeeded with the identity provider, but the server rejected the access token.',
                );
              }
            } catch (err) {
              if (
                !cancelled &&
                oidcUser?.access_token &&
                shouldPreserveOidcLogin(err, true) &&
                err instanceof ApiError
              ) {
                // Fresh SSO login is valid but the server is rate-limiting
                // verification: PRESERVE the OIDC user (storage + token) and
                // offer a manual retry instead of discarding the login.
                setActiveToken(oidcUser.access_token);
                applyPendingOidcRetry({
                  retryAfterSec: err.retryAfterSec,
                  startedAtMs: Date.now(),
                });
                setAuthError(
                  err.retryAfterSec
                    ? `Signed in with Authentik, but the server is temporarily rate-limiting requests. Retry in about ${err.retryAfterSec}s.`
                    : 'Signed in with Authentik, but the server is temporarily rate-limiting requests. Wait a moment and retry.',
                );
                setReady(true);
                return;
              }
              setActiveToken(null);
              await manager.removeUser().catch(() => {});
              if (!cancelled) {
                applyPendingOidcRetry(null);
                const detail =
                  err instanceof ApiError && err.status === 401
                    ? 'Sign-in succeeded with the identity provider, but the server rejected the access token. Check OIDC_ISSUER and OIDC_AUDIENCE.'
                    : err instanceof Error
                      ? err.message
                      : 'OIDC sign-in callback failed';
                setAuthError(detail);
              }
            }
          }

          const existingOidcUser = await manager.getUser();
          if (!cancelled && existingOidcUser && !existingOidcUser.expired && existingOidcUser.access_token) {
            setActiveToken(existingOidcUser.access_token);
            try {
              const me = await apiClient.getMe({ skipAuthRecovery: true });
              if (!cancelled && me.user) {
                setActiveUser(me.user);
                setReady(true);
                return;
              }
            } catch (err) {
              if (
                err instanceof ApiError &&
                shouldPreserveOidcLogin(err, Boolean(existingOidcUser.access_token))
              ) {
                // Rate-limited verification of a still-valid stored session:
                // preserve it and show the retry banner instead of dropping
                // the user back to a blank login.
                if (!cancelled) {
                  applyPendingOidcRetry({
                    retryAfterSec: err.retryAfterSec,
                    startedAtMs: Date.now(),
                  });
                  setAuthError(
                    err.retryAfterSec
                      ? `Your session is valid, but the server is temporarily rate-limiting requests. Retry in about ${err.retryAfterSec}s.`
                      : 'Your session is valid, but the server is temporarily rate-limiting requests. Wait a moment and retry.',
                  );
                  setReady(true);
                  return;
                }
              }
              if (err instanceof ApiError && err.status === 401) {
                const renewed = await refreshOidcSession(manager);
                if (!cancelled && renewed) {
                  applyPendingOidcRetry(null);
                  setReady(true);
                  return;
                }
                if (
                  !cancelled &&
                  shouldClearSessionAfterRefreshFailure(
                    renewed,
                    pendingOidcRetryRef.current,
                  )
                ) {
                  await clearAuthSession(
                    'Your session expired or was rejected by the server. Please sign in again.',
                  );
                  return;
                }
                if (!cancelled) {
                  // The silent renewal may have stored a FRESH token before
                  // its verification getMe hit the 429: preserve that token
                  // (not the just-rejected snapshot) for the Retry button.
                  setActiveToken(
                    preservedOidcTokenAfterRefreshFailure(
                      tokenRef.current,
                      existingOidcUser.access_token,
                    ),
                  );
                  setReady(true);
                  return;
                }
              }
            }
          } else if (!cancelled && existingOidcUser?.expired) {
            const renewed = await refreshOidcSession(manager);
            if (!cancelled && renewed) {
              setReady(true);
              return;
            }
            if (!cancelled && pendingOidcRetryRef.current) {
              // The refresh failed because the server is rate-limiting (429),
              // not because the session is beyond repair: keep a token for the
              // Retry button instead of wiping into a dead button. If
              // signinSilent() already stored a freshly renewed token before
              // the verification 429, that token wins over the pre-refresh
              // (expired) snapshot — otherwise Retry would resend the expired
              // token and trigger a 401 wipe.
              setActiveToken(
                preservedOidcTokenAfterRefreshFailure(
                  tokenRef.current,
                  existingOidcUser.access_token,
                ),
              );
              setReady(true);
              return;
            }
            setActiveToken(null);
            await manager.removeUser().catch(() => {});
          }
        }

        // Check saved static API key
        if (cfg.staticApiKeyEnabled) {
          const savedKey = window.localStorage.getItem(API_KEY_STORAGE);
          if (savedKey) {
            setActiveToken(savedKey);
            try {
              const me = await apiClient.getMe({ skipAuthRecovery: true });
              if (!cancelled && me.user) {
                setActiveUser(me.user);
                setReady(true);
                return;
              }
            } catch {
              window.localStorage.removeItem(API_KEY_STORAGE);
              setActiveToken(null);
            }
          }
        }

        if (!cancelled) {
          setReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          setAuthError(
            err instanceof Error
              ? `Unable to reach AgentMesh server: ${err.message}`
              : 'Unable to reach AgentMesh server',
          );
          setReady(true);
        }
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
      detachEvents?.();
    };
  }, [
    applyPendingOidcRetry,
    clearAuthSession,
    refreshOidcSession,
    setActiveToken,
    setActiveUser,
  ]);

  const retryOidcVerification = useCallback(async () => {
    const currentToken = tokenRef.current;
    if (!currentToken) return;
    setAuthError(null);
    try {
      const me = await apiClient.getMe({ skipAuthRecovery: true });
      if (me.user) {
        applyPendingOidcRetry(null);
        setActiveUser(me.user);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        applyPendingOidcRetry({
          retryAfterSec: err.retryAfterSec,
          startedAtMs: Date.now(),
        });
        setAuthError(
          'The server is still rate-limiting requests. Please wait a moment and retry.',
        );
      } else if (err instanceof ApiError && err.status === 401) {
        // The preserved token was rejected: drop it and require a fresh login.
        applyPendingOidcRetry(null);
        await clearAuthSession(
          'Your session was rejected by the server. Please sign in again.',
        );
      } else {
        setAuthError(err instanceof Error ? err.message : 'Retry failed');
      }
    }
  }, [applyPendingOidcRetry, clearAuthSession, setActiveUser]);

  const signInOidc = useCallback(async () => {
    setAuthError(null);
    applyPendingOidcRetry(null);
    const manager = userManagerRef.current;
    if (!manager) {
      setAuthError('OIDC is not configured on this server.');
      return;
    }
    try {
      await manager.signinRedirect();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Failed to start OIDC login');
    }
  }, [applyPendingOidcRetry]);

  const signInWithApiKey = useCallback(
    async (apiKey: string) => {
      const trimmed = apiKey.trim();
      if (!trimmed) {
        setAuthError('Please enter an API key.');
        return;
      }
      setAuthError(null);
      applyPendingOidcRetry(null);
      setActiveToken(trimmed);
      try {
        const me = await apiClient.getMe({ skipAuthRecovery: true });
        if (!me.user) {
          throw new ApiError(401, 'Invalid API key');
        }
        window.localStorage.setItem(API_KEY_STORAGE, trimmed);
        setActiveUser(me.user);
      } catch (err) {
        setActiveToken(null);
        window.localStorage.removeItem(API_KEY_STORAGE);
        setAuthError(err instanceof Error ? err.message : 'API key rejected');
      }
    },
    [applyPendingOidcRetry, setActiveToken, setActiveUser],
  );

  const signOut = useCallback(async () => {
    window.localStorage.removeItem(API_KEY_STORAGE);
    const wasOidc = userRef.current?.authMethod === 'oidc_jwt';
    setActiveToken(null);
    setActiveUser(null);
    setAuthError(null);
    applyPendingOidcRetry(null);
    if (wasOidc && userManagerRef.current) {
      try {
        await userManagerRef.current.removeUser();
      } catch {
        // ignore cleanup error
      }
    }
  }, [applyPendingOidcRetry, setActiveToken, setActiveUser]);

  const authenticated = Boolean(user);

  const value = useMemo<AuthContextValue>(
    () => ({
      ready,
      authenticated,
      config,
      user,
      token,
      authError,
      pendingOidcRetry,
      signInOidc,
      signInWithApiKey,
      signOut,
      ensureFreshToken,
      retryOidcVerification,
    }),
    [
      ready,
      authenticated,
      config,
      user,
      token,
      authError,
      pendingOidcRetry,
      signInOidc,
      signInWithApiKey,
      signOut,
      ensureFreshToken,
      retryOidcVerification,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      {!ready ? (
        <div className="flex h-full items-center justify-center bg-[var(--bg-canvas)] p-6">
          <div className="flex flex-col items-center gap-3">
            <div className="h-9 w-9 animate-spin rounded-full border-2 border-indigo-500 border-t-transparent" />
            <p className="text-sm text-[var(--text-secondary)]">Connecting to AgentMesh…</p>
          </div>
        </div>
      ) : !authenticated ? (
        <AuthSignInScreen
          config={config}
          authError={authError}
          pendingOidcRetry={pendingOidcRetry}
          onOidcSignIn={signInOidc}
          onApiKeySignIn={signInWithApiKey}
          onRetryOidc={retryOidcVerification}
        />
      ) : (
        children
      )}
    </AuthContext.Provider>
  );
}

export function AuthSignInScreen({
  config,
  authError,
  pendingOidcRetry,
  onOidcSignIn,
  onApiKeySignIn,
  onRetryOidc,
}: {
  config: PublicAuthConfig | null;
  authError: string | null;
  pendingOidcRetry?: PendingOidcRetry | null;
  onOidcSignIn: () => Promise<void>;
  onApiKeySignIn: (key: string) => Promise<void>;
  onRetryOidc?: () => Promise<void>;
}) {
  const [apiKey, setApiKey] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Countdown tick while a rate-limit retry notice is cooling down.
  useEffect(() => {
    if (!pendingOidcRetry?.retryAfterSec) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [pendingOidcRetry]);

  const retryCooldownSec = pendingOidcRetry?.retryAfterSec
    ? Math.max(
        0,
        Math.ceil(
          (pendingOidcRetry.startedAtMs + pendingOidcRetry.retryAfterSec * 1_000 - nowMs) /
            1_000,
        ),
      )
    : 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await onApiKeySignIn(apiKey);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-full items-center justify-center bg-[var(--bg-canvas)] p-4">
      <div className="w-full max-w-md rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-2xl">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
            <ShieldCheck className="h-6 w-6" />
          </div>
          <div>
            <h1 className="text-lg font-semibold text-[var(--text-primary)]">AgentMesh v3</h1>
            <p className="text-xs text-[var(--text-secondary)]">
              Sign in to access your coding workspace
            </p>
          </div>
        </div>

        {authError && (
          <div className="mb-4 flex items-start gap-2 rounded-xl border border-rose-600/30 bg-rose-50 px-3 py-2.5 text-xs text-rose-700 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-400">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{authError}</span>
          </div>
        )}

        <div className="space-y-4">
          {pendingOidcRetry && onRetryOidc && (
            <button
              type="button"
              disabled={retrying}
              onClick={async () => {
                setRetrying(true);
                try {
                  await onRetryOidc();
                } finally {
                  setRetrying(false);
                }
              }}
              className="flex w-full items-center justify-center gap-2 rounded-xl border border-indigo-500/40 bg-indigo-500/10 px-4 py-2.5 text-sm font-medium text-indigo-700 transition hover:bg-indigo-500/20 disabled:opacity-60 dark:text-indigo-300"
            >
              <RotateCcw className="h-4 w-4" />
              {retrying
                ? 'Retrying…'
                : retryCooldownSec > 0
                  ? `Retry connection (${retryCooldownSec}s)`
                  : 'Retry connection'}
            </button>
          )}

          {config?.oidcEnabled && (
            <button
              type="button"
              onClick={() => void onOidcSignIn()}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-indigo-500 active:scale-[0.99]"
            >
              <LogIn className="h-4 w-4" />
              Continue with Authentik SSO
            </button>
          )}

          {config?.oidcEnabled && config?.staticApiKeyEnabled && (
            <div className="flex items-center gap-3 text-xs text-[var(--text-muted)]">
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
              <span>or</span>
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
            </div>
          )}

          {(config?.staticApiKeyEnabled || !config?.oidcEnabled) && (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
                  API Key
                </span>
                <div className="relative">
                  <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="password"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="Enter your AgentMesh API key"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] py-2.5 pl-9 pr-3 text-base text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none sm:text-sm"
                  />
                </div>
              </label>
              <button
                type="submit"
                disabled={submitting || !apiKey.trim()}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-4 py-2.5 text-sm font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                {submitting ? 'Verifying…' : 'Sign in with API Key'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
