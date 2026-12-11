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
import { KeyRound, LogIn, ShieldCheck, AlertCircle } from 'lucide-react';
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

export interface AuthContextValue {
  ready: boolean;
  authenticated: boolean;
  config: PublicAuthConfig | null;
  user: AuthenticatedUser | null;
  token: string | null;
  authError: string | null;
  signInOidc: () => Promise<void>;
  signInWithApiKey: (apiKey: string) => Promise<void>;
  signOut: () => Promise<void>;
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

  const clearAuthSession = useCallback(
    async (errorMessage: string | null) => {
      window.localStorage.removeItem(API_KEY_STORAGE);
      const manager = userManagerRef.current;
      setActiveToken(null);
      setActiveUser(null);
      setAuthError(errorMessage);
      if (manager) {
        await manager.removeUser().catch(() => {});
      }
    },
    [setActiveToken, setActiveUser],
  );

  const refreshOidcSession = useCallback(
    async (manager: UserManager): Promise<boolean> => {
      if (!silentRenewInFlightRef.current) {
        silentRenewInFlightRef.current = (async () => {
          try {
            // If automaticSilentRenew already refreshed the stored user, adopt it without
            // issuing a competing refresh_token request (which would fail under rotation).
            const existing = await manager.getUser();
            if (
              existing &&
              !existing.expired &&
              existing.access_token &&
              existing.access_token !== tokenRef.current
            ) {
              setActiveToken(existing.access_token);
              const me = await apiClient.getMe({ skipAuthRecovery: true });
              if (me.user) {
                setActiveUser(me.user);
                return true;
              }
            }

            const renewed = await manager.signinSilent();
            if (!renewed?.access_token) {
              return false;
            }
            setActiveToken(renewed.access_token);
            const me = await apiClient.getMe({ skipAuthRecovery: true });
            if (!me.user) {
              return false;
            }
            setActiveUser(me.user);
            return true;
          } catch {
            return false;
          } finally {
            silentRenewInFlightRef.current = null;
          }
        })();
      }
      return silentRenewInFlightRef.current;
    },
    [setActiveToken, setActiveUser],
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
        await clearAuthSession('Your session has expired. Please sign in again.');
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
  }, [clearAuthSession, refreshOidcSession]);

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
              if (!ok && !cancelled && userRef.current?.authMethod === 'oidc_jwt') {
                void clearAuthSession('Your session has expired. Please sign in again.');
              }
            });
          };

          const onSilentRenewError = () => {
            if (cancelled) return;
            void manager.getUser().then((storedUser) => {
              if (
                !cancelled &&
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
                    !ok &&
                    storedUser.expired &&
                    !cancelled &&
                    userRef.current?.authMethod === 'oidc_jwt'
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
            try {
              const oidcUser = await manager.signinRedirectCallback();
              window.history.replaceState({}, document.title, '/');
              if (!cancelled && oidcUser?.access_token) {
                setActiveToken(oidcUser.access_token);
                const me = await apiClient.getMe({ skipAuthRecovery: true });
                if (!cancelled && me.user) {
                  setActiveUser(me.user);
                  setReady(true);
                  return;
                }
                throw new ApiError(
                  401,
                  'Sign-in succeeded with the identity provider, but the server rejected the access token.',
                );
              }
            } catch (err) {
              setActiveToken(null);
              await manager.removeUser().catch(() => {});
              if (!cancelled) {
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
              if (err instanceof ApiError && err.status === 401) {
                const renewed = await refreshOidcSession(manager);
                if (!cancelled && renewed) {
                  setReady(true);
                  return;
                }
                await clearAuthSession(
                  'Your session expired or was rejected by the server. Please sign in again.',
                );
              }
            }
          } else if (!cancelled && existingOidcUser?.expired) {
            const renewed = await refreshOidcSession(manager);
            if (!cancelled && renewed) {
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
  }, [clearAuthSession, refreshOidcSession, setActiveToken, setActiveUser]);

  const signInOidc = useCallback(async () => {
    setAuthError(null);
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
  }, []);

  const signInWithApiKey = useCallback(
    async (apiKey: string) => {
      const trimmed = apiKey.trim();
      if (!trimmed) {
        setAuthError('Please enter an API key.');
        return;
      }
      setAuthError(null);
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
    [setActiveToken, setActiveUser],
  );

  const signOut = useCallback(async () => {
    window.localStorage.removeItem(API_KEY_STORAGE);
    const wasOidc = userRef.current?.authMethod === 'oidc_jwt';
    setActiveToken(null);
    setActiveUser(null);
    setAuthError(null);
    if (wasOidc && userManagerRef.current) {
      try {
        await userManagerRef.current.removeUser();
      } catch {
        // ignore cleanup error
      }
    }
  }, [setActiveToken, setActiveUser]);

  const authenticated = Boolean(user);

  const value = useMemo<AuthContextValue>(
    () => ({
      ready,
      authenticated,
      config,
      user,
      token,
      authError,
      signInOidc,
      signInWithApiKey,
      signOut,
    }),
    [ready, authenticated, config, user, token, authError, signInOidc, signInWithApiKey, signOut],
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
          onOidcSignIn={signInOidc}
          onApiKeySignIn={signInWithApiKey}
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
  onOidcSignIn,
  onApiKeySignIn,
}: {
  config: PublicAuthConfig | null;
  authError: string | null;
  onOidcSignIn: () => Promise<void>;
  onApiKeySignIn: (key: string) => Promise<void>;
}) {
  const [apiKey, setApiKey] = useState('');
  const [submitting, setSubmitting] = useState(false);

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
