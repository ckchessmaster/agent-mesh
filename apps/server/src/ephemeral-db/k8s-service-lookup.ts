import { readFile as fsReadFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';

const DEFAULT_SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_ERROR_CACHE_TTL_MS = 5_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 3_000;

export interface K8sServiceHttpResponse {
  statusCode: number;
  body: string;
}

export type K8sServiceHttpGetter = (params: {
  url: string;
  headers: Record<string, string>;
  ca: string | Buffer;
  timeoutMs: number;
}) => Promise<K8sServiceHttpResponse>;

export interface K8sServiceLookupOptions {
  serviceName: string;
  namespace?: string;
  serviceAccountDir?: string;
  cacheTtlMs?: number;
  errorCacheTtlMs?: number;
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  readFile?: (path: string) => Promise<string>;
  httpGet?: K8sServiceHttpGetter;
  now?: () => number;
}

interface K8sServiceManifest {
  status?: {
    loadBalancer?: {
      ingress?: Array<{
        hostname?: string | null;
        ip?: string | null;
      }>;
    };
  };
}

function defaultHttpGet(params: {
  url: string;
  headers: Record<string, string>;
  ca: string | Buffer;
  timeoutMs: number;
}): Promise<K8sServiceHttpResponse> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      params.url,
      {
        method: 'GET',
        headers: params.headers,
        ca: params.ca,
        timeout: params.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Kubernetes API request timed out after ${params.timeoutMs}ms.`));
    });
    req.on('error', reject);
    req.end();
  });
}

function sanitizeLookupError(err: unknown, token?: string): string {
  let msg = err instanceof Error ? err.message : String(err);
  if (token && token.length >= 6) {
    msg = msg.split(token).join('[REDACTED]');
  }
  return msg.slice(0, 300);
}

/**
 * Resolves a Kubernetes LoadBalancer Service's assigned `.status.loadBalancer.ingress[0]`
 * (preferring `hostname`, then `ip`) via the in-cluster API with zero external dependencies.
 * Caches successes and failures briefly and deduplicates concurrent in-flight requests.
 */
export class K8sServiceEndpointResolver {
  private readonly saDir: string;
  private readonly cacheTtlMs: number;
  private readonly errorCacheTtlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly readFile: (path: string) => Promise<string>;
  private readonly httpGet: K8sServiceHttpGetter;
  private readonly getNow: () => number;

  private cachedHost: string | null = null;
  private cachedError: string | null = null;
  private cacheExpiresAtMs = 0;
  private inFlight: Promise<string> | null = null;

  constructor(private readonly options: K8sServiceLookupOptions) {
    this.saDir = options.serviceAccountDir ?? DEFAULT_SA_DIR;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.errorCacheTtlMs = options.errorCacheTtlMs ?? DEFAULT_ERROR_CACHE_TTL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.env = options.env ?? process.env;
    this.readFile = options.readFile ?? ((p) => fsReadFile(p, 'utf8'));
    this.httpGet = options.httpGet ?? defaultHttpGet;
    this.getNow = options.now ?? (() => Date.now());
  }

  async resolve(): Promise<string> {
    const nowMs = this.getNow();
    if (nowMs < this.cacheExpiresAtMs) {
      if (this.cachedHost) {
        return this.cachedHost;
      }
      if (this.cachedError) {
        throw new Error(this.cachedError);
      }
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const promise = this.fetchOnce()
      .then((host) => {
        this.cachedHost = host;
        this.cachedError = null;
        this.cacheExpiresAtMs = this.getNow() + this.cacheTtlMs;
        return host;
      })
      .catch((err) => {
        const message = sanitizeLookupError(err);
        this.cachedHost = null;
        this.cachedError = message;
        this.cacheExpiresAtMs = this.getNow() + this.errorCacheTtlMs;
        throw new Error(message);
      })
      .finally(() => {
        this.inFlight = null;
      });

    this.inFlight = promise;
    return promise;
  }

  private async fetchOnce(): Promise<string> {
    const apiHost = this.env.KUBERNETES_SERVICE_HOST?.trim();
    const apiPort = this.env.KUBERNETES_SERVICE_PORT_HTTPS?.trim() || '443';
    if (!apiHost) {
      throw new Error(
        'In-cluster Kubernetes API environment (KUBERNETES_SERVICE_HOST) is unavailable.',
      );
    }

    let token = '';
    let ca = '';
    let namespace = this.options.namespace?.trim() || '';
    try {
      token = (await this.readFile(`${this.saDir}/token`)).trim();
      ca = await this.readFile(`${this.saDir}/ca.crt`);
      if (!namespace) {
        namespace = (await this.readFile(`${this.saDir}/namespace`)).trim();
      }
    } catch (err) {
      throw new Error(
        `Unable to read Kubernetes ServiceAccount credentials from ${this.saDir}: ${sanitizeLookupError(err, token)}`,
      );
    }

    if (!token || !ca) {
      throw new Error(
        `Kubernetes ServiceAccount token or CA certificate in ${this.saDir} is empty.`,
      );
    }
    if (!namespace) {
      throw new Error('Unable to determine Kubernetes namespace for ephemeral DB LAN Service lookup.');
    }

    const formattedHost = apiHost.includes(':') && !apiHost.startsWith('[') ? `[${apiHost}]` : apiHost;
    const url = `https://${formattedHost}:${apiPort}/api/v1/namespaces/${encodeURIComponent(namespace)}/services/${encodeURIComponent(this.options.serviceName)}`;

    let res: K8sServiceHttpResponse;
    try {
      res = await this.httpGet({
        url,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        ca,
        timeoutMs: this.requestTimeoutMs,
      });
    } catch (err) {
      throw new Error(
        `Failed to query Kubernetes Service "${namespace}/${this.options.serviceName}": ${sanitizeLookupError(err, token)}`,
      );
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(
        `Kubernetes API returned HTTP ${res.statusCode} while reading Service "${namespace}/${this.options.serviceName}".`,
      );
    }

    let parsed: K8sServiceManifest;
    try {
      parsed = JSON.parse(res.body) as K8sServiceManifest;
    } catch {
      throw new Error(
        `Invalid JSON returned by Kubernetes API for Service "${namespace}/${this.options.serviceName}".`,
      );
    }

    const ingress = parsed.status?.loadBalancer?.ingress;
    const first = Array.isArray(ingress) ? ingress[0] : undefined;
    const host = (first?.hostname ?? '').trim() || (first?.ip ?? '').trim();
    if (!host) {
      throw new Error(
        `Service "${namespace}/${this.options.serviceName}" has no LoadBalancer IP or hostname assigned yet.`,
      );
    }

    return host;
  }
}
