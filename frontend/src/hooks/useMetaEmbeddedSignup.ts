import { useState, useCallback, useRef } from 'react';
import { whatsappService } from '../services/whatsapp.service';
import { WhatsappConfigData } from '@mailflow/shared';

export type EmbeddedSignupStatus =
  'idle' | 'loading_sdk' | 'ready' | 'signing_up' | 'processing' | 'connected' | 'error';

export interface EmbeddedSignupState {
  status: EmbeddedSignupStatus;
  error: string | null;
  config: WhatsappConfigData | null;
}

declare global {
  interface Window {
    FB: {
      init: (params: {
        appId: string;
        autoLogAppEvents?: boolean;
        xfbml?: boolean;
        version: string;
      }) => void;
      login: (
        callback: (response: FacebookLoginResponse) => void,
        opts?: {
          config_id?: string;
          scope?: string;
          response_type?: string;
          override_default_response_type?: boolean;
          redirect_uri?: string;
          extras?: Record<string, unknown>;
        }
      ) => void;
    };
    fbAsyncInit?: () => void;
  }
}

interface FacebookLoginResponse {
  status: 'connected' | 'not_authorized' | 'unknown';
  authResponse?: {
    code?: string;
    accessToken?: string;
    userID?: string;
    expiresIn?: number;
  };
}

let sdkLoaded = false;
let sdkLoading = false;
const sdkCallbacks: Array<() => void> = [];

function loadFacebookSDK(appId: string, graphVersion: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // ── Fast path: already fully initialised ──────────────────────────────
    if (sdkLoaded && window.FB) {
      resolve();
      return;
    }

    // ── Recovery path: window.FB exists but our flag is stale (e.g. HMR) ─
    if (window.FB) {
      try {
        window.FB.init({
          appId,
          autoLogAppEvents: true,
          xfbml: false,
          version: graphVersion,
        });
      } catch {
        // FB.init is idempotent in practice; swallow duplicate-init errors
      }
      sdkLoaded = true;
      sdkLoading = false;
      resolve();
      return;
    }

    // ── Script already in DOM but fbAsyncInit not yet fired ───────────────
    if (document.getElementById('facebook-jssdk')) {
      sdkCallbacks.push(resolve);
      // Poll until FB appears (max 15 s)
      const deadline = Date.now() + 15_000;
      const poll = setInterval(() => {
        if (window.FB) {
          clearInterval(poll);
          sdkLoaded = true;
          sdkLoading = false;
          const cbs = sdkCallbacks.splice(0);
          cbs.forEach((cb) => cb());
        } else if (Date.now() > deadline) {
          clearInterval(poll);
          sdkLoading = false;
          sdkCallbacks.length = 0;
          reject(
            new Error(
              'Facebook SDK is taking too long to load. Please refresh the page and try again.'
            )
          );
        }
      }, 200);
      return;
    }

    // ── Normal path: first load ───────────────────────────────────────────
    if (sdkLoading) {
      sdkCallbacks.push(resolve);
      return;
    }

    sdkLoading = true;
    sdkCallbacks.push(resolve);

    // Hard timeout — never leave the user stuck on "Loading Meta SDK…"
    const timeoutId = setTimeout(() => {
      if (!sdkLoaded) {
        sdkLoading = false;
        sdkCallbacks.length = 0;
        reject(
          new Error(
            'Facebook SDK failed to load within 15 seconds. Check your internet connection and try again.'
          )
        );
      }
    }, 15_000);

    window.fbAsyncInit = () => {
      clearTimeout(timeoutId);
      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: graphVersion,
      });

      sdkLoaded = true;
      sdkLoading = false;

      sdkCallbacks.forEach((cb) => cb());
      sdkCallbacks.length = 0;
    };

    const script = document.createElement('script');
    script.id = 'facebook-jssdk';
    script.src = 'https://connect.facebook.net/en_US/sdk.js';
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      clearTimeout(timeoutId);
      sdkLoading = false;
      sdkCallbacks.length = 0;
      reject(new Error('Failed to load Facebook SDK. Please check your internet connection.'));
    };

    // Insert before first existing script, or fall back to <head>
    const firstScript = document.getElementsByTagName('script')[0];
    if (firstScript?.parentNode) {
      firstScript.parentNode.insertBefore(script, firstScript);
    } else {
      document.head.appendChild(script);
    }
  });
}

export type OnboardingNumberType = 'new' | 'active';

export function useMetaEmbeddedSignup(
  onSuccess?: (config: WhatsappConfigData, warnings: string[]) => void
) {
  const [state, setState] = useState<EmbeddedSignupState>({
    status: 'idle',
    error: null,
    config: null,
  });

  const processingRef = useRef(false);

  const setStatus = useCallback((status: EmbeddedSignupStatus, error: string | null = null) => {
    setState((prev) => ({ ...prev, status, error }));
  }, []);

  const launch = useCallback(
    async (onboardingType: OnboardingNumberType = 'new', pin?: string) => {
      if (processingRef.current) return;
      processingRef.current = true;

      try {
        setStatus('loading_sdk');
        let appId: string;
        let configId: string;
        let graphApiVersion: string;

        try {
          const sdkConfig = await whatsappService.initConnect(onboardingType);
          appId = sdkConfig.appId;
          configId = sdkConfig.configId;
          graphApiVersion = sdkConfig.graphApiVersion;
        } catch (err) {
          const msg = (err as Error).message || 'Unable to retrieve WhatsApp App configuration.';
          setStatus('error', msg);
          return;
        }

        if (!appId || !configId) {
          setStatus(
            'error',
            'WhatsApp App ID or Config ID is not configured on the server. Please add WHATSAPP_APP_ID and WHATSAPP_CONFIG_ID to your .env file.'
          );
          return;
        }

        try {
          await loadFacebookSDK(appId, graphApiVersion);
        } catch (sdkErr) {
          setStatus(
            'error',
            (sdkErr as Error)?.message ||
              'Failed to load Facebook SDK. Please check your internet connection.'
          );
          return;
        }

        setStatus('signing_up');

        let metaWabaId: string | undefined;
        let metaPhoneId: string | undefined;
        // Set when Meta's session-info event reports the user cancelled or an error occurred.
        let sessionProblem: string | undefined;

        const messageHandler = (event: MessageEvent) => {
          if (event.origin && event.origin.includes('facebook.com')) {
            try {
              const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
              if (data?.type === 'WA_EMBEDDED_SIGNUP') {
                const info = data.data || data.event_data;
                const event = String(data.event || '');
                // Diagnostic log: event name, step and error code only — never IDs or tokens.
                console.info('[Meta Embedded Signup] session event', {
                  flow: onboardingType,
                  event: event || '(none)',
                  ...(info?.current_step ? { step: String(info.current_step) } : {}),
                  ...(info?.error_code ? { errorCode: String(info.error_code) } : {}),
                });
                if (event === 'CANCEL') {
                  sessionProblem = info?.current_step
                    ? `Signup was closed at step "${info.current_step}". Please try again.`
                    : 'Signup was cancelled. Please try again.';
                } else if (event === 'ERROR') {
                  sessionProblem = info?.error_message || 'Meta reported an error during signup.';
                } else if (info) {
                  // FINISH, FINISH_ONLY_WABA, FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING, …
                  metaWabaId = info.waba_id || info.wabaId || metaWabaId;
                  metaPhoneId = info.phone_number_id || info.phoneNumberId || metaPhoneId;
                }
              }
            } catch {
              // ignore non-json messages
            }
          }
        };

        window.addEventListener('message', messageHandler);

        try {
          await new Promise<void>((resolve, reject) => {
            window.FB.login(
              (response: FacebookLoginResponse) => {
                (async () => {
                  try {
                    const auth = response.authResponse;
                    if (response.status === 'connected' && (auth?.code || auth?.accessToken)) {
                      setStatus('processing');

                      const result = await whatsappService.handleCallback({
                        code: auth.code,
                        accessToken: auth.accessToken,
                        wabaId: metaWabaId,
                        phoneNumberId: metaPhoneId,
                        redirectUri: window.location.href,
                        onboardingType,
                        ...(onboardingType === 'new' && pin ? { pin } : {}),
                      });

                      setState({
                        status: 'connected',
                        error: null,
                        config: result.config,
                      });

                      onSuccess?.(result.config, result.warnings);
                      resolve();
                    } else if (response.status === 'not_authorized') {
                      reject(
                        new Error(
                          'WhatsApp Business permissions were not granted. Please allow the required permissions to connect.'
                        )
                      );
                    } else {
                      reject(
                        new Error(sessionProblem || 'Connection cancelled. Please try again.')
                      );
                    }
                  } catch (callbackErr: unknown) {
                    const axiosErr = callbackErr as {
                      response?: { data?: { error?: string } };
                      message?: string;
                    };
                    const msg =
                      axiosErr.response?.data?.error ||
                      axiosErr.message ||
                      'Failed to complete WhatsApp connection.';
                    reject(new Error(msg));
                  }
                })();
              },
              {
                config_id: configId,
                response_type: 'code',
                override_default_response_type: true,
                extras:
                  onboardingType === 'active'
                    ? // Existing WhatsApp Business App number (Coexistence): Embedded Signup v5,
                      // where WhatsApp Business app onboarding is on by default (no featureType).
                      { version: 'v5' }
                    : // New number: unchanged.
                      {
                        version: 'v4',
                        sessionInfoVersion: '3',
                      },
              }
            );
          });
        } finally {
          window.removeEventListener('message', messageHandler);
        }
      } catch (err: unknown) {
        const axiosErr = err as { response?: { data?: { error?: string } }; message?: string };
        const message =
          axiosErr.response?.data?.error ||
          axiosErr.message ||
          'An unexpected error occurred. Please try again.';
        setStatus('error', message);
      } finally {
        processingRef.current = false;
      }
    },
    [onSuccess, setStatus]
  );

  const reset = useCallback(() => {
    setState({ status: 'idle', error: null, config: null });
    processingRef.current = false;
    // Reset SDK loading flags so a fresh attempt can be made if the user
    // re-opens the modal after a failed or cancelled attempt.
    sdkLoaded = false;
    sdkLoading = false;
    sdkCallbacks.length = 0;
  }, []);

  return { ...state, launch, reset };
}
