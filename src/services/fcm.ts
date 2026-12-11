import { JWT } from 'google-auth-library';

/**
 * Firebase Cloud Messaging HTTP v1 client (BACKLOG N-02).
 *
 * Configured by two optional env vars, read lazily so boot never depends on them:
 *   FCM_SERVICE_ACCOUNT_JSON  the whole service-account key JSON (client_email, private_key, project_id)
 *   FCM_PROJECT_ID            the Firebase project id; falls back to the key's project_id
 * When either is missing or unreadable, getFcmClient() returns null and the sender records
 * NOT_CONFIGURED instead of sending. Neither value, nor a device token, is ever logged.
 */

export interface FcmMessage {
  token: string;
  title: string;
  body: string;
  /** String-only key/values delivered to the app (kind, route). */
  data: Record<string, string>;
  /** Android notification channel (one per preference group). */
  channelId: string;
}

export interface FcmSendResult {
  ok: boolean;
  /** True when FCM says this token will never work again: the caller deletes it. */
  prune: boolean;
  /** FCM error code or HTTP status, safe to log (never the response message). */
  code?: string;
}

export interface FcmClient {
  projectId: string;
  send(message: FcmMessage): Promise<FcmSendResult>;
}

export interface FcmDeps {
  fetch: typeof fetch;
  getAccessToken: () => Promise<string>;
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const SEND_TIMEOUT_MS = 10_000;

interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

export interface FcmConfig {
  projectId: string;
  serviceAccount: ServiceAccount;
}

/** Reads the env vars. Returns null (and says why, without values) when push is not set up. */
export function loadFcmConfig(env: NodeJS.ProcessEnv = process.env): { config: FcmConfig | null; reason?: string } {
  const raw = env.FCM_SERVICE_ACCOUNT_JSON?.trim();
  if (!raw) return { config: null, reason: 'FCM_SERVICE_ACCOUNT_JSON is not set' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { config: null, reason: 'FCM_SERVICE_ACCOUNT_JSON is not valid JSON' };
  }
  const sa = parsed as Partial<ServiceAccount> | null;
  if (!sa || typeof sa.client_email !== 'string' || typeof sa.private_key !== 'string' || !sa.client_email || !sa.private_key) {
    return { config: null, reason: 'FCM_SERVICE_ACCOUNT_JSON lacks client_email or private_key' };
  }
  const projectId = env.FCM_PROJECT_ID?.trim() || (typeof sa.project_id === 'string' ? sa.project_id : '');
  if (!projectId || !/^[a-z0-9-]{4,64}$/.test(projectId)) {
    return { config: null, reason: 'FCM_PROJECT_ID is not set or not a valid project id' };
  }
  return {
    config: { projectId, serviceAccount: { client_email: sa.client_email, private_key: sa.private_key, project_id: sa.project_id } },
  };
}

/** Classifies an FCM v1 error response. Exported for tests. */
export function classifyFcmError(status: number, body: unknown): FcmSendResult {
  const err = (
    body as {
      error?: {
        status?: string;
        message?: string;
        details?: { '@type'?: string; errorCode?: string; fieldViolations?: { field?: string }[] }[];
      };
    } | null
  )?.error;
  // A malformed body may send details as something other than an array.
  const details = Array.isArray(err?.details) ? err.details : [];
  const fcmCode = details.find((d) => typeof d?.errorCode === 'string')?.errorCode;
  const code = fcmCode || err?.status || `HTTP_${status}`;
  // UNREGISTERED: the app was uninstalled or the token expired.
  // INVALID_ARGUMENT is also what FCM returns for a malformed token, but equally for a bad
  // payload; pruning on the latter would wipe every user's tokens, so only prune when FCM says
  // the problem is the registration token: its message says so, or a google.rpc.BadRequest detail
  // names the field message.token.
  const tokenField = details.some(
    (d) => Array.isArray(d?.fieldViolations) && d.fieldViolations.some((v) => v?.field === 'message.token')
  );
  const tokenProblem = tokenField || /registration token/i.test(err?.message || '');
  const prune = code === 'UNREGISTERED' || (code === 'INVALID_ARGUMENT' && tokenProblem);
  return { ok: false, prune, code };
}

export function createFcmClient(config: FcmConfig, deps?: Partial<FcmDeps>): FcmClient {
  let jwt: JWT | null = null;
  const getAccessToken =
    deps?.getAccessToken ??
    (async () => {
      jwt ??= new JWT({ email: config.serviceAccount.client_email, key: config.serviceAccount.private_key, scopes: [SCOPE] });
      const { token } = await jwt.getAccessToken(); // cached by the library until near expiry
      if (!token) throw new Error('FCM access token unavailable');
      return token;
    });
  const doFetch = deps?.fetch ?? fetch;
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/messages:send`;

  return {
    projectId: config.projectId,
    async send(m: FcmMessage): Promise<FcmSendResult> {
      let accessToken: string;
      try {
        accessToken = await getAccessToken();
      } catch (e: any) {
        return { ok: false, prune: false, code: 'AUTH_FAILED' };
      }
      const payload = {
        message: {
          token: m.token,
          notification: { title: m.title, body: m.body },
          data: m.data,
          // PRIVATE asks Android to hide the title and body on a secure lock screen, but it only takes
          // effect when the user's lock-screen setting hides sensitive content; with "show all content"
          // the text is still shown. APNs has no per-message equivalent (iOS follows the user's Show
          // Previews setting). The real protection is the neutral template text in pushSender.ts.
          android: { priority: 'HIGH', notification: { channel_id: m.channelId, visibility: 'PRIVATE' } },
          apns: { headers: { 'apns-priority': '10' }, payload: { aps: { sound: 'default' } } },
        },
      };
      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch (e: any) {
        return { ok: false, prune: false, code: e?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK' };
      }
      if (res.ok) return { ok: true, prune: false };
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        /* non-JSON error body */
      }
      return classifyFcmError(res.status, body);
    },
  };
}

let cached: { client: FcmClient | null } | null = null;
let override: { client: FcmClient | null } | null = null;

/** The process-wide client, or null when push is not configured. Logs once why it is off. */
export function getFcmClient(): FcmClient | null {
  if (override) return override.client;
  if (!cached) {
    const { config, reason } = loadFcmConfig();
    cached = { client: config ? createFcmClient(config) : null };
    if (!config) console.info(`Push notifications are off: ${reason}. Notifications are recorded in-app only.`);
  }
  return cached.client;
}

/** Tests only: replace the client (null = not configured), or pass undefined to restore. */
export function setFcmClientForTests(client: FcmClient | null | undefined): void {
  override = client === undefined ? null : { client };
  cached = null;
}
