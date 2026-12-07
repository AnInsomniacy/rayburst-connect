import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiAuthError, ApiCompatibilityError } from '@/lib/api';
import { DownloadOrchestrator, type OrchestratorDeps } from '@/lib/download/orchestrator';
import type { RequestHeaderContext } from '@/lib/download/request-context';
import { DEFAULT_DOWNLOAD_SETTINGS } from '@/lib/schema';
import { downloadItem as item, downloadDeps as deps } from '../fixtures/download';

function desktopClient(ready = true) {
  const client = deps().desktopClient;
  vi.mocked(client.isReady).mockResolvedValue(ready);
  return client;
}

function deferredAdd() {
  let resolve!: (value: { action: 'added'; gid: string }) => void;
  const promise = new Promise<{ action: 'added'; gid: string }>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('DownloadOrchestrator', () => {
  let baseDeps: OrchestratorDeps;

  beforeEach(() => {
    baseDeps = deps();
  });

  it('ignores stale Firefox replay events without work or log noise', async () => {
    const orchestrator = new DownloadOrchestrator(baseDeps);

    await expect(
      orchestrator.handleFirefoxCreatedDownload(item({ state: 'complete' })),
    ).resolves.toBe(false);
    expect(baseDeps.downloads.cancel).not.toHaveBeenCalled();
    expect(baseDeps.diagnosticLog.append).not.toHaveBeenCalled();
  });

  it('retains Firefox responses after routing failure', async () => {
    const client = desktopClient(true);
    const add = vi.spyOn(client, 'addDownload').mockResolvedValue({ action: 'added', gid: 'gid' });
    const successDeps = deps({ desktopClient: client });
    const success = new DownloadOrchestrator(successDeps);
    const candidate = (({ id: _id, state: _state, ...rest }) => rest)(item());

    await expect(success.handleFirefoxResponseTakeover(candidate)).resolves.toBe(true);
    expect(add).toHaveBeenCalledTimes(1);

    add.mockRejectedValue(new Error('offline'));
    const fallbackDeps = deps({ desktopClient: client });
    const fallback = new DownloadOrchestrator(fallbackDeps);
    await expect(fallback.handleFirefoxResponseTakeover(candidate)).resolves.toBe(false);
    expect(fallbackDeps.downloads.cancel).not.toHaveBeenCalled();
    await expect(fallback.handleFirefoxCreatedDownload(item())).resolves.toBe(false);
    expect(fallbackDeps.downloads.cancel).not.toHaveBeenCalled();
  });

  it('forwards the complete authenticated request context without logging sensitive values', async () => {
    const client = desktopClient(true);
    const add = vi.spyOn(client, 'addDownload').mockResolvedValue({ action: 'added', gid: 'gid' });
    const requestHeaderContext: RequestHeaderContext = {
      url: 'https://example.com/file.zip',
      createdAt: Date.now(),
      referer: 'https://example.com/page',
      userAgent: 'Browser/1.0',
      cookie: 'session=secret',
      requestHeaders: [{ name: 'Accept', value: 'application/zip' }],
    };
    const contextDeps = deps({ desktopClient: client });
    const orchestrator = new DownloadOrchestrator(contextDeps);

    await orchestrator.handleFirefoxCreatedDownload(
      item({ filename: 'archive.zip', requestHeaderContext }),
    );

    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        cookie: 'session=secret',
        userAgent: 'Browser/1.0',
        requestHeaders: [{ name: 'Accept', value: 'application/zip' }],
        filename: 'archive.zip',
      }),
    );
    const event = vi.mocked(contextDeps.diagnosticLog.append).mock.calls.at(-1)?.[0];
    expect(event).toMatchObject({
      code: 'download_delegated',
      context: { hasCookie: true, headerCount: 1 },
    });
    expect(JSON.stringify(event)).not.toContain('session=secret');
  });

  it('submits the original URL and credentials while retaining the CDN URL as metadata', async () => {
    const client = desktopClient(true);
    const add = vi.spyOn(client, 'addDownload').mockResolvedValue({ action: 'added', gid: 'gid' });
    const orchestrator = new DownloadOrchestrator(deps({ desktopClient: client }));
    const url = 'https://origin.example/download';
    const finalUrl = 'https://cdn.example/file.zip';
    await orchestrator.handleFirefoxCreatedDownload(
      item({
        url,
        finalUrl,
        requestHeaderContext: {
          url,
          createdAt: Date.now(),
          cookie: 'origin=one',
          requestHeaders: [],
        },
      }),
    );
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ url, finalUrl, cookie: 'origin=one' }),
    );
  });

  it('forwards tentative browser names as suggestions', async () => {
    const client = desktopClient(true);
    const add = vi.spyOn(client, 'addDownload').mockResolvedValue({ action: 'added', gid: 'gid' });
    const orchestrator = new DownloadOrchestrator(deps({ desktopClient: client }));

    await orchestrator.handleFirefoxCreatedDownload(
      item({
        url: 'https://example.com/download',
        finalUrl: 'https://example.com/download',
        filename: 'download',
      }),
    );

    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ filename: 'download', filenameSource: 'suggested' }),
    );
  });

  it('routes explicit HTTP and protocol URLs through the desktop API', async () => {
    const client = desktopClient(true);
    const add = vi.spyOn(client, 'addDownload').mockResolvedValue({ action: 'added', gid: 'gid' });
    const orchestrator = new DownloadOrchestrator(deps({ desktopClient: client }));

    await orchestrator.sendUrl('https://example.com/file.zip', 'https://example.com', {
      source: 'context-menu',
    });
    await orchestrator.sendUrl('magnet:?xt=urn:btih:abc', '', {
      source: 'external-protocol',
    });

    expect(add).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        url: 'https://example.com/file.zip',
        referer: 'https://example.com',
      }),
    );
    expect(add).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ url: expect.stringMatching(/^magnet:/) }),
    );
  });

  it('activates once and retries an explicit delivery', async () => {
    const client = desktopClient(false);
    const add = vi
      .spyOn(client, 'addDownload')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ action: 'added', gid: 'gid' });
    const activateDesktop = vi.fn().mockResolvedValue(true);
    const orchestrator = new DownloadOrchestrator(deps({ desktopClient: client, activateDesktop }));

    await orchestrator.sendUrl('https://example.com/file.zip', '', { source: 'context-menu' });

    expect(activateDesktop).toHaveBeenCalledWith(15_000);
    expect(add).toHaveBeenCalledTimes(2);
  });

  it.each([
    [new ApiAuthError(), 'api-auth-failed', 'api_auth_failed'],
    [new ApiCompatibilityError('3.9.9', true), 'api-incompatible', 'download_delivery_failed'],
  ])('does not activate after a permanent preflight failure: %s', async (error, reason, code) => {
    const client = desktopClient(true);
    vi.spyOn(client, 'addDownload').mockRejectedValue(error);
    const failureDeps = deps({ desktopClient: client });
    const orchestrator = new DownloadOrchestrator(failureDeps);
    await expect(
      orchestrator.sendUrl('https://example.com/file.zip', '', { source: 'context-menu' }),
    ).rejects.toThrow(reason);
    expect(failureDeps.activateDesktop).not.toHaveBeenCalled();
    expect(failureDeps.diagnosticLog.append).toHaveBeenCalledTimes(1);
    expect(failureDeps.diagnosticLog.append).toHaveBeenCalledWith(
      expect.objectContaining({ code, level: 'error' }),
    );
  });

  it('logs cookie degradation and continues without cookies', async () => {
    const client = desktopClient(true);
    const add = vi.spyOn(client, 'addDownload').mockResolvedValue({ action: 'added', gid: 'gid' });
    const cookieDeps = deps({
      desktopClient: client,
      cookies: { getAll: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    const orchestrator = new DownloadOrchestrator(cookieDeps);

    await orchestrator.handleFirefoxCreatedDownload(item());

    expect(add).toHaveBeenCalledWith(expect.not.objectContaining({ cookie: expect.anything() }));
    expect(cookieDeps.diagnosticLog.append).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'cookie_collect_failed', level: 'warn' }),
    );
  });

  it('retains desktop ownership when browser cancellation needs reconciliation', async () => {
    const cancelDeps = deps({
      downloads: {
        cancel: vi.fn().mockRejectedValue(new Error('cancel failed')),
        erase: vi.fn().mockResolvedValue(undefined),
        pause: vi.fn().mockResolvedValue(undefined),
        resume: vi.fn().mockResolvedValue(undefined),
      },
    });
    const orchestrator = new DownloadOrchestrator(cancelDeps);

    await expect(orchestrator.handleFirefoxCreatedDownload(item())).resolves.toBe(true);
    expect(cancelDeps.diagnosticLog.append).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'download_cancel_failed', level: 'warn' }),
    );
  });

  it('suppresses routine skip noise while retaining actionable rule skips', async () => {
    const quietDeps = deps({
      getSettings: () => ({
        ...structuredClone(DEFAULT_DOWNLOAD_SETTINGS),
        enabled: false,
      }),
    });
    await new DownloadOrchestrator(quietDeps).handleFirefoxCreatedDownload(item());
    expect(quietDeps.diagnosticLog.append).not.toHaveBeenCalled();

    const ruleDeps = deps({
      getSiteRules: () => [{ id: 'skip', pattern: 'example.com', action: 'always-skip' }],
    });
    await new DownloadOrchestrator(ruleDeps).handleFirefoxCreatedDownload(item());
    expect(ruleDeps.diagnosticLog.append).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'download_skipped',
        context: expect.objectContaining({ stage: 'site-rule' }),
      }),
    );
  });

  it('records why a page-made download was not taken over (#121)', async () => {
    const blobDeps = deps();
    await new DownloadOrchestrator(blobDeps).handleFirefoxCreatedDownload(
      item({ url: 'blob:https://example.com/6f1c', finalUrl: 'blob:https://example.com/6f1c' }),
    );
    expect(blobDeps.diagnosticLog.append).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'download_skipped',
        context: expect.objectContaining({ stage: 'scheme', scheme: 'blob:' }),
      }),
    );
    expect(blobDeps.diagnosticLog.append).not.toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ url: expect.anything() }) }),
    );
  });

  it('asks the desktop to verify what the browser received', async () => {
    const add = vi.mocked(baseDeps.desktopClient.addDownload);
    await new DownloadOrchestrator(baseDeps).handleChromiumTakeover(item());
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ verify: true, mime: 'application/zip', size: 10_000_000 }),
    );
    add.mockClear();
    await new DownloadOrchestrator(baseDeps).sendUrl('https://example.com/other.zip', '', {
      source: 'context-menu',
    });
    expect(add).toHaveBeenCalledWith(expect.not.objectContaining({ verify: true }));
  });

  it('lets the browser continue when the desktop answers fallback', async () => {
    vi.mocked(baseDeps.desktopClient.addDownload).mockResolvedValue({
      action: 'fallback',
      reason: 'web-page',
    });
    const orchestrator = new DownloadOrchestrator(baseDeps);
    await expect(orchestrator.handleChromiumTakeover(item())).resolves.toBe(false);
    expect(baseDeps.downloads.cancel).not.toHaveBeenCalled();
    expect(baseDeps.downloads.resume).toHaveBeenCalledWith(1);
    expect(baseDeps.diagnosticLog.append).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'download_restored_to_browser',
        context: expect.objectContaining({ reason: 'desktop-fallback', error: 'web-page' }),
      }),
    );
  });

  it('cancels the browser download the user declined in the desktop', async () => {
    vi.mocked(baseDeps.desktopClient.addDownload).mockResolvedValue({ action: 'cancelled' });
    const orchestrator = new DownloadOrchestrator(baseDeps);
    await expect(orchestrator.handleChromiumTakeover(item())).resolves.toBe(true);
    expect(baseDeps.downloads.cancel).toHaveBeenCalledWith(1);
  });

  it('cancels a duplicate browser download instead of letting the browser keep it', async () => {
    const pending = deferredAdd();
    vi.mocked(baseDeps.desktopClient.addDownload).mockReturnValueOnce(pending.promise);
    const orchestrator = new DownloadOrchestrator(baseDeps);
    const first = orchestrator.handleChromiumTakeover(item({ id: 1 }));
    await expect(orchestrator.handleChromiumTakeover(item({ id: 2 }))).resolves.toBe(true);
    expect(baseDeps.downloads.cancel).toHaveBeenCalledWith(2);
    expect(baseDeps.downloads.resume).not.toHaveBeenCalledWith(2);
    expect(baseDeps.onDuplicateBlocked).toHaveBeenCalledTimes(1);
    expect(baseDeps.desktopClient.addDownload).toHaveBeenCalledTimes(1);
    pending.resolve({ action: 'added', gid: 'gid' });
    await expect(first).resolves.toBe(true);
    expect(baseDeps.downloads.cancel).toHaveBeenCalledWith(1);
  });

  it('lets a later request through once the first went back to the browser', async () => {
    vi.mocked(baseDeps.desktopClient.addDownload)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ action: 'added', gid: 'gid' });
    const orchestrator = new DownloadOrchestrator(baseDeps);
    await expect(orchestrator.handleChromiumTakeover(item({ id: 1 }))).resolves.toBe(false);
    await expect(orchestrator.handleChromiumTakeover(item({ id: 2 }))).resolves.toBe(true);
    expect(baseDeps.onDuplicateBlocked).not.toHaveBeenCalled();
    expect(baseDeps.downloads.cancel).toHaveBeenCalledWith(2);
  });

  it('never releases the browser download after a lost answer', async () => {
    const add = vi
      .mocked(baseDeps.desktopClient.addDownload)
      .mockRejectedValue(new Error('reply lost'));
    const orchestrator = new DownloadOrchestrator(baseDeps);
    await expect(orchestrator.handleChromiumTakeover(item())).resolves.toBe(false);
    expect(add).toHaveBeenCalledTimes(1);
    expect(baseDeps.downloads.cancel).not.toHaveBeenCalled();
    expect(baseDeps.downloads.resume).toHaveBeenCalledWith(1);
  });
});
