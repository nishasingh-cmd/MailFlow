import { useState, useEffect, useCallback } from 'react';
import { WhatsappConfigData } from '@mailflow/shared';
import { whatsappService } from '../../services/whatsapp.service';
import { useMetaEmbeddedSignup } from '../../hooks/useMetaEmbeddedSignup';
import { useToast } from '../../hooks/useToast';
import { Button, Badge, Skeleton, ConfirmModal, Input } from '../ui';

interface WhatsappIntegrationTabProps {
  config: WhatsappConfigData;
  onUpdated: () => void;
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return 'N/A';
  return new Date(iso).toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function StatusBadge({ status }: { status: WhatsappConfigData['status'] }) {
  if (status === 'CONNECTED')
    return (
      <Badge variant="success" size="md" dot>
        Connected
      </Badge>
    );
  if (status === 'MOCK_ACTIVE')
    return (
      <Badge variant="brand" size="md" dot>
        Mock Provider Active
      </Badge>
    );
  if (status === 'FAILED')
    return (
      <Badge variant="error" size="md" dot>
        Disconnected / Failed
      </Badge>
    );
  return (
    <Badge variant="neutral" size="md" dot>
      Disconnected
    </Badge>
  );
}

const CONNECT_STEPS = [
  { id: 'loading_sdk', label: 'Loading Facebook SDK...' },
  { id: 'signing_up', label: 'Opening Meta Signup...' },
  { id: 'processing', label: 'Exchanging credentials...' },
] as const;

function ConnectingProgress({ currentStep }: { currentStep: string }) {
  const activeIdx = CONNECT_STEPS.findIndex((s) => s.id === currentStep);

  return (
    <div className="space-y-6 py-8">
      <div className="flex flex-col items-center gap-3">
        <div className="w-14 h-14 rounded-full bg-brand-500/15 flex items-center justify-center">
          <svg
            className="w-7 h-7 text-brand-400"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
        </div>
        <h3 className="text-base font-semibold text-[var(--content-primary)]">
          Connecting to Meta…
        </h3>
        <p className="text-sm text-[var(--content-secondary)] text-center max-w-xs">
          Complete the Meta signup in the popup window. Do not close it.
        </p>
      </div>

      <div className="space-y-3 max-w-xs mx-auto">
        {CONNECT_STEPS.map((step, idx) => {
          const isDone = idx < activeIdx;
          const isActive = idx === activeIdx;
          return (
            <div key={step.id} className="flex items-center gap-3">
              <div
                className={`w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold flex-shrink-0 transition-all ${
                  isDone
                    ? 'bg-green-500/20 text-green-400'
                    : isActive
                      ? 'bg-brand-500/20 text-brand-400 ring-2 ring-brand-500/30'
                      : 'bg-[var(--surface-hover)] text-[var(--content-tertiary)]'
                }`}
              >
                {isDone ? '✓' : idx + 1}
              </div>
              <span
                className={`text-sm ${
                  isActive
                    ? 'text-[var(--content-primary)] font-medium'
                    : isDone
                      ? 'text-green-400'
                      : 'text-[var(--content-tertiary)]'
                }`}
              >
                {step.label}
              </span>
              {isActive && (
                <div className="ml-auto flex gap-1">
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      className="w-1.5 h-1.5 rounded-full bg-brand-400 animate-pulse"
                      style={{ animationDelay: `${i * 0.15}s` }}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ConnectedDashboard({
  config,
  onRefresh,
  onDisconnect,
  refreshing,
}: {
  config: WhatsappConfigData;
  onRefresh: () => void;
  onDisconnect: () => void;
  refreshing: boolean;
}) {
  const rows = [
    { label: 'Business Name', value: config.businessName || '—' },
    { label: 'Display Phone', value: config.displayPhone || config.phoneNumberId || '—' },
    { label: 'Phone Number ID', value: config.phoneNumberId || '—' },
    { label: 'Business Account ID', value: config.businessAccountId || '—' },
    { label: 'Provider', value: 'Meta WhatsApp Cloud API' },
    { label: 'Graph API Version', value: config.graphApiVersion || 'v25.0' },
    { label: 'Connected At', value: formatDate(config.connectedAt) },
    { label: 'Last Verified', value: formatDate(config.lastTestedAt) },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-green-500/15 flex items-center justify-center text-green-400">
            <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2.5}
                d="M5 13l4 4L19 7"
              />
            </svg>
          </div>
          <div>
            <h3 className="text-base font-semibold text-[var(--content-primary)]">
              {config.businessName || 'WhatsApp Business'}
            </h3>
            <p className="text-xs text-[var(--content-secondary)]">
              {config.displayPhone || config.phoneNumberId || 'Phone connected'}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <StatusBadge status={config.status} />
        </div>
      </div>

      {refreshing ? (
        <div className="rounded-xl border border-[var(--surface-border)] bg-[var(--surface-card)] p-6 space-y-4">
          {rows.map((_, i) => (
            <Skeleton key={i} variant="text" className={`h-5 ${i % 2 === 0 ? 'w-3/4' : 'w-1/2'}`} />
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--surface-border)] bg-[var(--surface-card)] divide-y divide-[var(--surface-border)]">
          {rows.map((row) => (
            <div key={row.label} className="flex items-center justify-between px-5 py-3.5">
              <span className="text-xs font-medium text-[var(--content-secondary)] w-44 flex-shrink-0">
                {row.label}
              </span>
              <span className="text-xs text-[var(--content-primary)] font-mono text-right truncate">
                {row.value}
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <Button
          variant="outline"
          onClick={onRefresh}
          loading={refreshing}
          disabled={refreshing}
          id="wa-refresh-btn"
        >
          Refresh Status
        </Button>

        <Button
          variant="ghost"
          onClick={onDisconnect}
          disabled={refreshing}
          className="text-red-400 hover:text-red-300 hover:bg-red-500/10"
          id="wa-disconnect-btn"
        >
          Disconnect
        </Button>
      </div>
    </div>
  );
}

function DisconnectedState({
  status,
  errorMessage,
  onConnect,
  connecting,
}: {
  status: WhatsappConfigData['status'];
  errorMessage?: string | null;
  onConnect: () => void;
  connecting: boolean;
}) {
  return (
    <div className="space-y-5">
      {status === 'FAILED' && errorMessage && (
        <div className="p-4 rounded-xl border border-red-500/30 bg-red-500/10 text-red-300 text-xs flex items-start gap-3">
          <svg
            className="w-5 h-5 flex-shrink-0 text-red-400 mt-0.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
            />
          </svg>
          <div>
            <p className="font-semibold text-red-200">Connection Failed</p>
            <p className="text-red-300/90 mt-0.5">{errorMessage}</p>
          </div>
        </div>
      )}

      {status === 'MOCK_ACTIVE' && (
        <div className="p-4 rounded-xl border border-indigo-500/30 bg-indigo-500/10 text-indigo-300 text-xs flex items-start gap-3">
          <svg
            className="w-5 h-5 flex-shrink-0 text-indigo-400 mt-0.5"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
          <div>
            <p className="font-semibold text-black dark:text-white">Mock Mode Enabled</p>
            <p className="text-black dark:text-neutral-200 mt-0.5">
              MailFlow is simulating WhatsApp dispatches with 2–4 second delays and mock message
              IDs. Connect your Meta WhatsApp Business Account to send real messages.
            </p>
          </div>
        </div>
      )}

      <div className="rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-card)] p-8 flex flex-col items-center text-center gap-5">
        <div className="w-20 h-20 rounded-3xl bg-gradient-to-br from-green-500/20 to-emerald-600/10 border border-green-500/20 flex items-center justify-center text-green-400 shadow-lg">
          <svg className="w-10 h-10" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.8}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
            />
          </svg>
        </div>

        <div className="space-y-2">
          <h3 className="text-xl font-bold text-[var(--content-primary)]">
            Connect WhatsApp Business
          </h3>
          <p className="text-sm text-[var(--content-secondary)] max-w-sm leading-relaxed">
            Use Meta's official Embedded Signup to link your WhatsApp Business Account. No manual
            token copying — everything is automatic.
          </p>
        </div>

        <ul className="text-xs text-[var(--content-secondary)] space-y-1.5 text-left">
          {[
            'Automatic credential exchange',
            'AES-256 encrypted storage',
            'Instant connection verification',
            'No manual token required',
          ].map((item) => (
            <li key={item} className="flex items-center gap-2">
              <span className="text-green-400 flex-shrink-0">✓</span>
              {item}
            </li>
          ))}
        </ul>

        <Button
          variant="primary"
          onClick={onConnect}
          loading={connecting}
          disabled={connecting}
          id="wa-connect-btn"
          className="w-full max-w-xs"
        >
          {connecting ? 'Connecting…' : 'Connect WhatsApp'}
        </Button>

        <p className="text-xs text-black dark:text-white max-w-xs font-medium">
          A Meta popup will open. Log in to Facebook, select your Business Manager and phone number,
          then grant permissions.
        </p>

        <div className="text-black dark:text-neutral-100 text-xs text-left space-y-1.5 max-w-sm mt-3">
          <p className="font-bold text-black dark:text-white">
            Note: If Facebook shows "JSSDK option is not toggled":
          </p>
          <ol className="list-decimal list-inside space-y-1 text-black dark:text-neutral-200 text-[11px] font-mono">
            <li>
              Go to{' '}
              <strong className="text-black dark:text-white font-bold">
                developers.facebook.com
              </strong>{' '}
              &rarr; Your App (ID:{' '}
              <span className="font-bold text-black dark:text-white">28291286250455039</span>)
            </li>
            <li>
              Navigate to{' '}
              <strong className="text-black dark:text-white font-bold">Facebook Login</strong>{' '}
              &rarr; <strong className="text-black dark:text-white font-bold">Settings</strong>
            </li>
            <li>
              Set{' '}
              <strong className="text-black dark:text-white font-bold">
                Log in with JavaScript SDK
              </strong>{' '}
              to <strong className="text-black dark:text-white font-bold">YES</strong>
            </li>
            <li>
              Add your app domain (e.g.{' '}
              <span className="font-bold text-black dark:text-white">
                http://192.168.0.110:5173
              </span>
              ) under{' '}
              <strong className="text-black dark:text-white font-bold">
                Allowed Domains for JavaScript SDK
              </strong>
            </li>
          </ol>
        </div>
      </div>
    </div>
  );
}

export function WhatsappIntegrationTab({
  config: initialConfig,
  onUpdated,
}: WhatsappIntegrationTabProps) {
  const { toast } = useToast();

  const [config, setConfig] = useState<WhatsappConfigData>(initialConfig);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [showDisconnectConfirm, setShowDisconnectConfirm] = useState(false);

  const [showManualForm, setShowManualForm] = useState(false);
  const [manualToken, setManualToken] = useState('');
  const [manualPhoneId, setManualPhoneId] = useState('');
  const [manualWabaId, setManualWabaId] = useState('');
  const [manualLoading, setManualLoading] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);

  useEffect(() => {
    setConfig(initialConfig);
  }, [initialConfig]);

  const {
    status: signupStatus,
    error: signupError,
    launch: launchSignup,
    reset: resetSignup,
  } = useMetaEmbeddedSignup(
    useCallback(
      (newConfig: WhatsappConfigData, warnings: string[]) => {
        setConfig(newConfig);
        toast.success('WhatsApp Business connected successfully!');
        warnings.forEach((w) => toast.warning({ title: 'Action needed', description: w }));
        onUpdated();
      },
      [toast, onUpdated]
    )
  );

  const isConnecting =
    signupStatus === 'loading_sdk' ||
    signupStatus === 'signing_up' ||
    signupStatus === 'processing';

  const isConnected = config.status === 'CONNECTED' && !isConnecting;
  const hasError = signupStatus === 'error';

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const result = await whatsappService.refresh();
      setConfig(result.config);
      toast.success('Connection details refreshed.');
      onUpdated();
    } catch (err) {
      toast.error((err as Error).message || 'Failed to refresh connection details.');
    } finally {
      setRefreshing(false);
    }
  };

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      await whatsappService.disconnect();
      const result = await whatsappService.getConnectionStatus();
      setConfig(result.config);
      toast.info('WhatsApp account disconnected. All message history preserved.');
      onUpdated();
      resetSignup();
    } catch (err) {
      toast.error((err as Error).message || 'Failed to disconnect WhatsApp account.');
    } finally {
      setDisconnecting(false);
      setShowDisconnectConfirm(false);
    }
  };

  const handleReloadStatus = async () => {
    setLoading(true);
    try {
      const result = await whatsappService.getConnectionStatus();
      setConfig(result.config);
    } catch {
      // silently ignore
    } finally {
      setLoading(false);
    }
  };

  const handleConnect = () => {
    resetSignup();
    launchSignup();
  };

  const handleManualConnect = async () => {
    if (!manualToken.trim() || !manualPhoneId.trim()) {
      setManualError('Access Token and Phone Number ID are both required.');
      return;
    }
    setManualLoading(true);
    setManualError(null);
    try {
      const result = await whatsappService.manualConnect({
        accessToken: manualToken.trim(),
        phoneNumberId: manualPhoneId.trim(),
        wabaId: manualWabaId.trim() || undefined,
      });
      setConfig(result.config);
      toast.success('WhatsApp Business connected via manual token!');
      setShowManualForm(false);
      setManualToken('');
      setManualPhoneId('');
      setManualWabaId('');
      onUpdated();
    } catch (err) {
      setManualError((err as Error).message || 'Failed to connect. Check your token and IDs.');
    } finally {
      setManualLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4 animate-fade-in">
        <Skeleton variant="rect" className="w-full h-24 rounded-xl" />
        <Skeleton variant="rect" className="w-full h-64 rounded-xl" />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-2xl animate-fade-in">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-[var(--content-primary)]">
            WhatsApp Business Configuration
          </h2>
          <p className="text-xs text-[var(--content-secondary)] mt-0.5">
            Connect your Meta WhatsApp Business Account via official Embedded Signup.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {!isConnecting && <StatusBadge status={config.status} />}
          <button
            onClick={handleReloadStatus}
            title="Reload status"
            className="text-[var(--content-tertiary)] hover:text-[var(--content-primary)] text-sm transition-colors"
          >
            ↻
          </button>
        </div>
      </div>

      {isConnecting ? (
        <div className="rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-card)] p-6">
          <ConnectingProgress currentStep={signupStatus} />
        </div>
      ) : isConnected ? (
        <ConnectedDashboard
          config={config}
          onRefresh={handleRefresh}
          onDisconnect={() => setShowDisconnectConfirm(true)}
          refreshing={refreshing}
        />
      ) : (
        <DisconnectedState
          status={hasError ? 'FAILED' : config.status}
          errorMessage={hasError ? signupError : config.errorMessage}
          onConnect={handleConnect}
          connecting={isConnecting}
        />
      )}

      <ConfirmModal
        isOpen={showDisconnectConfirm}
        title="Disconnect WhatsApp?"
        description={
          <span>
            This will remove your Meta credentials from MailFlow. Your{' '}
            <strong>message history, delivery logs, and analytics</strong> will be preserved.
            <br />
            <br />
            You can reconnect at any time.
          </span>
        }
        confirmLabel="Yes, Disconnect"
        cancelLabel="Keep Connected"
        variant="danger"
        loading={disconnecting}
        onConfirm={handleDisconnect}
        onCancel={() => setShowDisconnectConfirm(false)}
      />

      <div className="rounded-2xl border border-[var(--surface-border)] bg-[var(--surface-card)] overflow-hidden">
        <button
          onClick={() => {
            setShowManualForm((v) => !v);
            setManualError(null);
          }}
          className="w-full flex items-center justify-between px-5 py-4 text-sm font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-elevated)] transition-colors"
          id="wa-manual-token-toggle"
        >
          <span className="flex items-center gap-2">
            <span>Manual Token Setup</span>
            <span className="text-2xs font-normal text-[var(--content-tertiary)] px-1.5 py-0.5 rounded bg-[var(--surface-elevated)] border border-[var(--surface-border)]">
              Advanced
            </span>
          </span>
          <span
            className="text-[var(--content-tertiary)] transition-transform"
            style={{ transform: showManualForm ? 'rotate(180deg)' : 'rotate(0deg)' }}
          >
            ▾
          </span>
        </button>

        {showManualForm && (
          <div className="px-5 pb-6 pt-3 space-y-5 border-t border-[var(--surface-border)]">
            <div className="text-black dark:text-neutral-100 text-xs space-y-2">
              <p className="font-bold text-black dark:text-white text-sm">
                Use this when Embedded Signup fails with permission errors
              </p>
              <p className="text-black dark:text-neutral-200 leading-relaxed">
                The FB.login popup gives a User Access Token that cannot access production WhatsApp
                Business numbers. You need a{' '}
                <strong className="text-black dark:text-white font-bold">
                  permanent System User Access Token
                </strong>{' '}
                from Meta Business Manager.
              </p>
              <ol className="list-decimal list-inside space-y-1 text-black dark:text-neutral-200 font-mono text-[11px] mt-2">
                <li>
                  Go to{' '}
                  <strong className="text-black dark:text-white font-bold">
                    business.facebook.com
                  </strong>{' '}
                  → Settings → System Users
                </li>
                <li>
                  Create a System User with{' '}
                  <strong className="text-black dark:text-white font-bold">Admin</strong> role
                </li>
                <li>
                  Click <strong className="text-black dark:text-white font-bold">Add Assets</strong>{' '}
                  → Apps → select your WhatsApp app → grant Full Control
                </li>
                <li>
                  Click{' '}
                  <strong className="text-black dark:text-white font-bold">
                    Generate New Token
                  </strong>{' '}
                  → select your app
                </li>
                <li>
                  Tick{' '}
                  <span className="font-bold text-black dark:text-white">
                    whatsapp_business_management
                  </span>{' '}
                  +{' '}
                  <span className="font-bold text-black dark:text-white">
                    whatsapp_business_messaging
                  </span>
                </li>
                <li>Copy the token and paste below</li>
              </ol>
            </div>

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-[var(--content-secondary)] mb-1.5">
                  System User Access Token <span className="text-red-400">*</span>
                </label>
                <Input
                  id="wa-manual-token-input"
                  placeholder="EAAi... (permanent system user token)"
                  value={manualToken}
                  onChange={(e) => {
                    setManualToken(e.target.value);
                    setManualError(null);
                  }}
                  type="password"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--content-secondary)] mb-1.5">
                  Phone Number ID <span className="text-red-400">*</span>
                  <span className="ml-2 text-2xs text-[var(--content-tertiary)] font-normal">
                    found in Meta Dashboard → WhatsApp → API Setup
                  </span>
                </label>
                <Input
                  id="wa-manual-phone-id-input"
                  placeholder="e.g. 1194987650372629"
                  value={manualPhoneId}
                  onChange={(e) => {
                    setManualPhoneId(e.target.value);
                    setManualError(null);
                  }}
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-[var(--content-secondary)] mb-1.5">
                  WhatsApp Business Account ID
                  <span className="ml-2 text-2xs text-[var(--content-tertiary)] font-normal">
                    optional
                  </span>
                </label>
                <Input
                  id="wa-manual-waba-id-input"
                  placeholder="e.g. 1428341879273527"
                  value={manualWabaId}
                  onChange={(e) => setManualWabaId(e.target.value)}
                />
              </div>
            </div>

            {manualError && (
              <div className="p-3 rounded-lg border border-red-500/30 bg-red-500/10 text-red-300 text-xs leading-relaxed">
                <p className="font-semibold text-red-200 mb-0.5">Connection Failed</p>
                {manualError}
              </div>
            )}

            <div className="flex items-center gap-3 pt-1">
              <Button
                variant="primary"
                onClick={handleManualConnect}
                loading={manualLoading}
                disabled={manualLoading || !manualToken.trim() || !manualPhoneId.trim()}
                id="wa-manual-connect-btn"
              >
                {manualLoading ? 'Validating & Saving…' : 'Save & Connect'}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setShowManualForm(false);
                  setManualError(null);
                }}
                disabled={manualLoading}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
