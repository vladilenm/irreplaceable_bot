import { lookup as dnsLookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { request as httpRequest, type Agent, type ClientRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { RUNTIME_DEFAULTS } from './runtime-defaults.js';

export interface MediaDescriptor { type: 'photo' | 'video'; url: string }
export type MediaDownloadFailureReason =
  | 'unsafe_url' | 'unsafe_dns' | 'dns' | 'network' | 'timeout' | 'aborted'
  | 'http_status' | 'wrong_mime' | 'too_large' | 'empty_body' | 'invalid_signature' | 'redirects';
export type MediaDownloadResult =
  | { ok: true; data: Buffer; filename: string }
  | { ok: false; retryable: boolean; reason: MediaDownloadFailureReason };
export type MediaDownloader = (
  media: MediaDescriptor,
  options: { signal: AbortSignal; consumeBytes?: (count: number) => boolean },
) => Promise<MediaDownloadResult>;
export interface MediaDownloaderOptions {
  agent?: Agent | ((url: URL) => Agent);
  timeoutMs?: number;
  photoMaxBytes?: number;
  videoMaxBytes?: number;
  lookup?: (hostname: string) => Promise<readonly LookupAddress[]>;
  request?: (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;
}

type DownloadFailure = Extract<MediaDownloadResult, { ok: false }>;
type RequestResult = MediaDownloadResult | { redirect: string };
const failure = (reason: MediaDownloadFailureReason, retryable = false): DownloadFailure => ({ ok: false, reason, retryable });
const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) blocked.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  // Only native global unicast: exclude mapped IPv4, NAT64, local and multicast ranges.
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

function parsePublicUrl(value: string): URL | null {
  try {
    if (value.trim() !== value || /[\\\u0000-\u0020\u007f]/u.test(value)) return null;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const rawAuthority = value.match(/^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i)?.[1];
    if (!rawAuthority || rawAuthority.includes('%') || rawAuthority.includes('@')) return null;
    const rawHostname = rawAuthority.startsWith('[')
      ? rawAuthority.slice(1, rawAuthority.indexOf(']'))
      : rawAuthority.split(':')[0]!;
    const family = isIP(hostname);
    if (family) {
      // WHATWG URL normalizes hexadecimal, octal and short IPv4 forms. Reject those spellings.
      if (family === 4 && rawHostname !== hostname) return null;
      if (!isPublicAddress(hostname)) return null;
    } else {
      const normalized = hostname.toLowerCase().replace(/\.$/, '');
      if (!normalized.includes('.') || normalized === 'localhost' || normalized.endsWith('.localhost')) return null;
    }
    return url;
  } catch {
    return null;
  }
}

function mediaExtension(type: MediaDescriptor['type'], contentType: string | undefined): string | null {
  const mime = contentType?.split(';')[0]?.trim().toLowerCase();
  if (type === 'video') return mime === 'video/mp4' ? 'mp4' : null;
  return ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as Record<string, string>)[mime ?? ''] ?? null;
}

function hasSignature(data: Buffer, extension: string): boolean {
  if (extension === 'jpg') return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  if (extension === 'png') return data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (extension === 'webp') return data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP';
  return extension === 'mp4' && data.length >= 12 && data.toString('latin1', 4, 8) === 'ftyp';
}

/** Downloads bounded, validated bytes. Never returns URLs or raw errors in failures. */
export function createMediaDownloader(config: MediaDownloaderOptions = {}): MediaDownloader {
  const lookup = config.lookup ?? ((hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
  const timeoutMs = config.timeoutMs ?? RUNTIME_DEFAULTS.telegram.media.downloadTimeoutMs;
  return async (media, { signal, consumeBytes }) => {
    if (signal.aborted) return failure('aborted', true);
    const maxBytes = media.type === 'photo' ? (config.photoMaxBytes ?? RUNTIME_DEFAULTS.telegram.media.photoMaxBytes) : (config.videoMaxBytes ?? RUNTIME_DEFAULTS.telegram.media.videoMaxBytes);
    let stopped: DownloadFailure | undefined;
    let stopRequest: ((result: DownloadFailure) => void) | undefined;
    let resolveCancellation!: (value: DownloadFailure) => void;
    const cancellation = new Promise<DownloadFailure>((resolve) => { resolveCancellation = resolve; });
    const stop = (reason: 'timeout' | 'aborted') => {
      if (stopped) return;
      stopped = failure(reason, true);
      stopRequest?.(stopped);
      resolveCancellation(stopped);
    };
    const abort = () => stop('aborted');
    signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => stop('timeout'), timeoutMs);

    const requestOnce = (url: URL, address: LookupAddress): Promise<RequestResult> => new Promise((resolve) => {
      let settled = false;
      let request: ClientRequest | undefined;
      let response: IncomingMessage | undefined;
      const chunks: Buffer[] = [];
      let bytes = 0;
      const finish = (result: RequestResult, destroy = true) => {
        if (settled) return;
        settled = true;
        stopRequest = undefined;
        if (destroy) { response?.destroy(); request?.destroy(); }
        chunks.length = 0;
        resolve(result);
      };
      stopRequest = (result) => finish(result);
      const hostname = url.hostname.replace(/^\[|\]$/g, '');
      const requestOptions: RequestOptions = {
        protocol: url.protocol,
        // Pin the destination, including for socks5h agents which resolve opts.host remotely.
        hostname: address.address,
        family: address.family,
        port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
        method: 'GET', path: `${url.pathname}${url.search}`,
        headers: { Host: url.host, 'Accept-Encoding': 'identity' },
        agent: typeof config.agent === 'function' ? config.agent(url) : config.agent,
        ...(url.protocol === 'https:' ? {
          // A proxy agent may replace/remove host before TLS. Verify the intended peer explicitly.
          checkServerIdentity: (_host: string, certificate) => checkServerIdentity(hostname, certificate),
          ...(!isIP(hostname) ? { servername: hostname } : {}),
        } : {}),
      };
      try {
        const requestFunction = config.request ?? (url.protocol === 'https:' ? httpsRequest : httpRequest);
        request = requestFunction(requestOptions, (incoming) => {
          response = incoming;
          response.on('error', () => finish(failure('network', true)));
          response.on('aborted', () => finish(failure('network', true)));
          response.on('close', () => { if (!settled) finish(failure('network', true)); });
          if (settled || stopped) { response.destroy(); return; }
          const status = response.statusCode ?? 0;
          if ([301, 302, 303, 307, 308].includes(status)) {
            const location = response.headers.location;
            finish(location ? { redirect: location } : failure('redirects'));
            return;
          }
          if (status < 200 || status >= 300) {
            finish(failure('http_status', status === 408 || status === 429 || status >= 500 || status === 0));
            return;
          }
          const extension = mediaExtension(media.type, response.headers['content-type']);
          if (!extension) { finish(failure('wrong_mime')); return; }
          const contentLength = response.headers['content-length'];
          if (contentLength !== undefined && Number(contentLength) > maxBytes) { finish(failure('too_large')); return; }
          response.on('data', (chunk: Buffer) => {
            if (settled) return;
            const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (bytes + data.length > maxBytes) { finish(failure('too_large')); return; }
            try {
              if (consumeBytes && !consumeBytes(data.length)) { finish(failure('too_large')); return; }
            } catch { finish(failure('network', true)); return; }
            bytes += data.length;
            chunks.push(data);
          });
          response.on('end', () => {
            if (settled) return;
            if (bytes === 0) { finish(failure('empty_body')); return; }
            const data = Buffer.concat(chunks, bytes);
            if (!hasSignature(data, extension)) { finish(failure('invalid_signature')); return; }
            finish({ ok: true, data, filename: `media.${extension}` }, false);
          });
        });
        request.on('error', () => finish(failure('network', true)));
        if (settled || stopped) { request.destroy(); return; }
        request.end();
      } catch { finish(failure('network', true)); }
    });

    const download = async (): Promise<MediaDownloadResult> => {
      let target = media.url;
      for (let redirects = 0; ; redirects += 1) {
        if (stopped) return stopped;
        const url = parsePublicUrl(target);
        if (!url) return failure('unsafe_url');
        const hostname = url.hostname.replace(/^\[|\]$/g, '');
        let addresses: readonly LookupAddress[];
        try {
          const family = isIP(hostname);
          addresses = family ? [{ address: hostname, family }] : await lookup(hostname);
        } catch { return stopped ?? failure('dns', true); }
        if (stopped) return stopped;
        if (!addresses.length) return failure('dns', true);
        if (addresses.some(({ address, family }) => isIP(address) !== family || !isPublicAddress(address))) return failure('unsafe_dns');
        // Pinning disables Happy Eyeballs; prefer IPv4 for hosts whose egress has no IPv6.
        const address = addresses.find((entry) => entry.family === 4) ?? addresses[0]!;
        const result = await requestOnce(url, address);
        if (!('redirect' in result)) return result;
        if (redirects >= 3) return failure('redirects');
        try {
          // Validate absolute and protocol-relative spellings before WHATWG URL normalizes them.
          if (/^[a-z][a-z\d+.-]*:/i.test(result.redirect)) target = result.redirect;
          else if (result.redirect.startsWith('//')) target = `${url.protocol}${result.redirect}`;
          else {
            if (/[\\\u0000-\u0020\u007f]/u.test(result.redirect)) return failure('unsafe_url');
            target = new URL(result.redirect, url).href;
          }
        } catch { return failure('unsafe_url'); }
      }
    };
    try {
      return await Promise.race([download(), cancellation]);
    } catch {
      return stopped ?? failure('network', true);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
    }
  };
}
