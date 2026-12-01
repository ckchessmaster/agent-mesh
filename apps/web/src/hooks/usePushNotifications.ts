import { useCallback, useEffect, useState } from 'react';
import { apiClient } from '../api/client';

export type PushState = 'unsupported' | 'disabled_server' | 'unsubscribed' | 'subscribed' | 'denied';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function usePushNotifications(authenticated: boolean) {
  const [pushState, setPushState] = useState<PushState>('unsubscribed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null);

  useEffect(() => {
    if (!authenticated) return;
    if (
      typeof window === 'undefined' ||
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window)
    ) {
      setPushState('unsupported');
      return;
    }

    let cancelled = false;

    const init = async () => {
      try {
        const reg = await navigator.serviceWorker.register('/sw.js');
        const vapid = await apiClient.getVapidPublicKey().catch(() => ({
          enabled: false,
          publicKey: null,
        }));
        if (cancelled) return;

        if (!vapid.enabled || !vapid.publicKey) {
          setVapidPublicKey(null);
          setPushState('disabled_server');
          return;
        }
        setVapidPublicKey(vapid.publicKey);

        if (Notification.permission === 'denied') {
          setPushState('denied');
          return;
        }

        const existing = await reg.pushManager.getSubscription();
        if (cancelled) return;
        setPushState(existing ? 'subscribed' : 'unsubscribed');
      } catch {
        if (!cancelled) {
          setPushState('unsupported');
        }
      }
    };

    void init();
    return () => {
      cancelled = true;
    };
  }, [authenticated]);

  const togglePush = useCallback(async () => {
    setError(null);
    if (pushState === 'unsupported' || pushState === 'disabled_server') return;
    if (pushState === 'denied') {
      setError('Notifications are blocked in your browser settings.');
      return;
    }

    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();

      if (existing) {
        const endpoint = existing.endpoint;
        await existing.unsubscribe();
        await apiClient.unsubscribePush(endpoint).catch(() => {});
        setPushState('unsubscribed');
        return;
      }

      if (!vapidPublicKey) {
        setPushState('disabled_server');
        return;
      }

      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setPushState(permission === 'denied' ? 'denied' : 'unsubscribed');
        return;
      }

      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });

      const json = sub.toJSON();
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!json.endpoint || !p256dh || !auth) {
        throw new Error('Browser returned incomplete push subscription keys.');
      }

      await apiClient.subscribePush({
        endpoint: json.endpoint,
        keys: { p256dh, auth },
      });
      setPushState('subscribed');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to toggle push notifications');
    } finally {
      setBusy(false);
    }
  }, [pushState, vapidPublicKey]);

  return {
    pushState,
    busy,
    error,
    togglePush,
  };
}
