/** One HTTPS request: proxy variables, trusted certificates of the machine, exact headers. */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { NetworkError } from './errors.ts';

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: string;
  /** The body as it was received, for a binary one. */
  bytes: Uint8Array;
}

export type HttpSend = (request: HttpRequest) => Promise<HttpResponse>;

const TIMEOUT_MS = 180_000;
const MAX_REDIRECTS = 10;

let trusted: string[] | undefined;
/** Node's certificates, plus those of the system (company proxies) and SSL_CERT_FILE. */
function certificates(): string[] {
  if (!trusted) {
    trusted = [...tls.rootCertificates];
    if (typeof tls.getCACertificates === 'function') {
      trusted.push(...tls.getCACertificates('system'), ...tls.getCACertificates('extra'));
    }
    const file = process.env.SSL_CERT_FILE;
    if (file && fs.existsSync(file)) trusted.push(fs.readFileSync(file, 'utf8'));
  }
  return trusted;
}

/** The proxy of an HTTPS URL, from HTTPS_PROXY and NO_PROXY (lowercase names win). */
export function proxyFor(url: URL, env: NodeJS.ProcessEnv = process.env): URL | null {
  const proxy = env.https_proxy ?? env.HTTPS_PROXY;
  if (!proxy) return null;
  const host = url.hostname.toLowerCase();
  for (const entry of (env.no_proxy ?? env.NO_PROXY ?? '').split(',')) {
    const name = entry.trim().toLowerCase().replace(/^\*?\./, '');
    if (name === '*') return null;
    if (name && (host === name || host.endsWith(`.${name}`) || `${host}:${url.port || '443'}` === name)) return null;
  }
  return new URL(proxy.includes('://') ? proxy : `http://${proxy}`);
}

/** A tunnel to the host through the proxy. */
function tunnel(proxy: URL, target: URL): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const host = `${target.hostname}:${target.port || '443'}`;
    const headers: Record<string, string> = { Host: host };
    if (proxy.username) {
      const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
    }
    const request = http.request({
      host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT', path: host, headers, agent: false,
    });
    request.setTimeout(TIMEOUT_MS, () => request.destroy(new Error('timed out')));
    request.on('error', reject);
    request.on('connect', (response, socket) => {
      if (response.statusCode === 200) resolve(socket);
      else {
        socket.destroy();
        reject(new Error(`Tunnel connection failed: ${response.statusCode ?? ''} ${response.statusMessage ?? ''}`));
      }
    });
    request.end();
  });
}

async function sendOnce(request: HttpRequest): Promise<HttpResponse> {
  const url = new URL(request.url);
  const proxy = proxyFor(url);
  const socket = proxy ? await tunnel(proxy, url) : null;
  const headers: Record<string, string> = { ...request.headers, 'Accept-Encoding': 'identity', Connection: 'close' };
  if (request.body !== null) headers['Content-Length'] = String(Buffer.byteLength(request.body));
  return new Promise((resolve, reject) => {
    // The path as it is written: URL would encode the quotes of an OData filter.
    const path = /^[^:]+:\/\/[^/?#]*([^#]*)/.exec(request.url)?.[1] || '/';
    const options: https.RequestOptions = {
      method: request.method, hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || 443,
      path: path.startsWith('/') ? path : `/${path}`, headers, ca: certificates(), agent: false,
    };
    if (socket) {
      const servername = net.isIP(url.hostname) ? '' : url.hostname;
      options.createConnection = () => tls.connect({ socket, servername, host: url.hostname, ca: certificates() });
    }
    const req = https.request(options, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const all: Record<string, string | undefined> = {};
        for (const [name, value] of Object.entries(response.headers)) all[name] = Array.isArray(value) ? value[0] : value;
        const bytes = Buffer.concat(chunks);
        resolve({ status: response.statusCode ?? 0, headers: all, body: bytes.toString('utf8'), bytes });
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(request.body ?? undefined);
  });
}

export const send: HttpSend = async (request) => {
  let current = request;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    let response: HttpResponse;
    try {
      response = await sendOnce(current);
    } catch (error) {
      const cause = error instanceof AggregateError ? (error.errors[0] as unknown) : error;
      const message = cause instanceof Error ? cause.message : String(cause);
      const lost = message === 'timed out' || (cause as NodeJS.ErrnoException).code === 'ECONNRESET';
      throw new NetworkError(`<urlopen error ${message}>`, lost);
    }
    const location = response.headers.location;
    if (current.method !== 'GET' || ![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
    const next = new URL(location, current.url);
    // The token is only ever sent to the environment it was asked for.
    if (next.origin !== new URL(current.url).origin) return response;
    const { 'Content-Type': _type, ...headers } = current.headers;
    current = { ...current, headers, url: next.href };
  }
  throw new NetworkError('<urlopen error too many redirects>');
};
