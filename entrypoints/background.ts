import { respondWith } from '@/lib/messaging';
import { MediaApiError } from '@/lib/api';
import { browser, type Browser } from 'wxt/browser';
import { DownloadOrchestrator, type DownloadCandidate } from '@/lib/download/orchestrator';
import { holdChromiumDownload } from '@/lib/download/chromium-takeover';
import { DuplicateDownloadGuard } from '@/lib/download/duplicate-guard';
import { RequestHeaderContextStore } from '@/lib/download/request-context';
import { parseFirefoxDownloadResponse } from '@/lib/download/firefox-response';
import { ApiAuthError, ApiCompatibilityError, ApiEngineError, DesktopApiClient } from '@/lib/api';
import { startMediaBackground } from '@/lib/media/background';
import { fileRequestContext } from '@/lib/media/request-context';
import { mediaFileName } from '@/lib/media/detection';
import {
  DesktopActivationError,
  activateDesktop,
  createDesktopActivationCoordinator,
  desktopLink,
  nativeHosts,
  type DesktopActionResponse,
} from '@/lib/desktop';
import {
  CONTEXT_MENU_CONTEXTS,
  CONTEXT_MENU_ID,
  NOTIFICATION_ICON,
  buildDuplicateDownloadNotification,
  extractContextMenuUrl,
  hasCookieForwardingAccess,
  hasDownloadUiAccess,
  isExternalProtocol,
  partitionedTabCookies,
  tabCookieStoreId,
  type ExternalProtocol,
} from '@/lib/browser';
import {
  loadDesktopMemory,
  loadDiagnosticEvents,
  loadSnapshot,
  rememberDesktop,
  saveDiagnosticEvents,
  updateDesktopMemory,
  updateSettings,
} from '@/lib/storage';
import {
  DEFAULT_DIAGNOSTIC_SETTINGS,
  DEFAULT_DOWNLOAD_SETTINGS,
  isLocalApiHost,
  parseConnectionConfig,
  parseDownloadSettings,
  parseDiagnosticSettings,
  parseSiteRules,
  parseUiPrefs,
  type DiagnosticCode,
  type DownloadSettings,
  type SiteRule,
} from '@/lib/schema';
import { createDiagnosticJournal, type DiagnosticInput } from '@/lib/diagnostics';
import { BrowserBypass, parseBypassMessage } from '@/lib/download/bypass';
import { I18nEngine } from '@/shared/i18n/engine';
import { resolveLocaleId } from '@/shared/i18n/dictionaries';
import { FALLBACK_LOCALE } from '@/shared/i18n/locales';

export default defineBackground(() => {
  // ─── State (restored from storage on each SW wake) ────
  let settings: DownloadSettings = structuredClone(DEFAULT_DOWNLOAD_SETTINGS);
  let siteRules: SiteRule[] = [];
  let configLoaded = false;

  const bgI18n = new I18nEngine(FALLBACK_LOCALE);
  const diagnosticLog = createDiagnosticJournal({
    load: loadDiagnosticEvents,
    save: saveDiagnosticEvents,
    maxEvents: DEFAULT_DIAGNOSTIC_SETTINGS.maxEvents,
    onPersistError: (error) => {
      console.warn('[Rayburst] Diagnostic persistence failed:', error);
    },
  });
  const requestHeaderContexts = new RequestHeaderContextStore();
  const duplicateDownloadGuard = new DuplicateDownloadGuard();
  let connectionConfig = parseConnectionConfig(null);
  // Remembers which desktop answered, to start the same one next time.
  const desktopClient = new DesktopApiClient(connectionConfig, (desktop) => {
    void rememberDesktop(desktop).catch(() => undefined);
  });
  const activateDesktopAndWait = createDesktopActivationCoordinator();

  // ─── Logging ──────────────────────────────────────────

  function log(
    level: DiagnosticInput['level'],
    code: DiagnosticCode,
    message: string,
    context?: DiagnosticInput['context'],
  ): void {
    diagnosticLog.append({ level, code, message, context });
  }

  const logInfo = log.bind(null, 'info');
  const logWarn = log.bind(null, 'warn');
  const logError = log.bind(null, 'error');

  function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  // ─── Config Loading ───────────────────────────────────
  // One read per Service Worker lifecycle; storage.onChanged keeps the
  // in-memory config in sync afterwards.

  let configLoadPromise: Promise<void> | null = null;

  function ensureConfigLoaded(): Promise<void> {
    configLoadPromise ??= (async () => {
      try {
        const data = await loadSnapshot();
        settings = data.settings;
        diagnosticLog.setMaxEvents(data.diagnostics.maxEvents);
        siteRules = data.siteRules;
        connectionConfig = data.connection;
        desktopClient.updateConfig(connectionConfig);
        bgI18n.setLocale(effectiveLocale(data.uiPrefs.locale));
      } catch (e) {
        logError('config_load_failed', 'Configuration could not be loaded; defaults are active', {
          error: errorMessage(e),
        });
      } finally {
        configLoaded = true;
        syncFilenameListener();
      }
    })();
    return configLoadPromise;
  }

  function effectiveLocale(locale: string): string {
    return locale === 'auto' ? resolveLocaleId(browser.i18n.getUILanguage()) : locale;
  }

  // ─── Download Bar ─────────────────────────────────────

  async function applyDownloadBarPreference(): Promise<void> {
    // Firefox does not support browser.downloads.setUiOptions.
    if (import.meta.env.FIREFOX) return;
    if (!settings.hideDownloadBar) {
      const canRestore = await hasDownloadUiAccess().catch(() => false);
      if (!canRestore) return;
    }
    await browser.downloads.setUiOptions({ enabled: !settings.hideDownloadBar });
  }

  function applyDownloadBarPreferenceSafely(): void {
    applyDownloadBarPreference().catch((e) => {
      logWarn('download_bar_failed', 'Download bar preference could not be applied', {
        error: errorMessage(e),
      });
    });
  }

  // ─── Desktop Activation ───────────────────────────────

  /**
   * Starts the desktop through Native Messaging, or through its link in a tab
   * when the user chose the link. Unattended Native Messaging failures
   * suggest the link once; the popup suggests it on its own.
   */
  async function activateDesktopApp(unattended: boolean): Promise<(() => void) | void> {
    await ensureConfigLoaded();
    // A Rayburst on another machine cannot be started from here; it is waited for.
    if (!isLocalApiHost(connectionConfig.host)) return;
    const protocol = (await loadDesktopMemory()).desktop?.protocol ?? null;
    if (settings.desktopUnavailable.openLink) {
      const link = desktopLink(protocol);
      logInfo('desktop_link_opened', 'Rayburst was started through its link', { link });
      return openDesktopLink(link);
    }
    try {
      await activateDesktop(
        (hostName, message) => browser.runtime.sendNativeMessage(hostName, message),
        nativeHosts(protocol, import.meta.env.FIREFOX),
      );
    } catch (error) {
      if (unattended && error instanceof DesktopActivationError) void suggestDesktopLink();
      throw error;
    }
  }

  /** A focused tab shows the browser's confirmation for the link. */
  async function openDesktopLink(url: string): Promise<() => void> {
    const { id } = await browser.tabs.create({ url, active: true });
    const close = () => {
      clearTimeout(timer);
      if (id !== undefined) void browser.tabs.remove(id).catch(() => undefined);
    };
    // Closed when the wait ends, or after a minute when nothing waits.
    const timer = setTimeout(close, 60_000);
    return close;
  }

  const DESKTOP_LINK_NOTIFICATION = 'desktop-link';
  const DESKTOP_UNREACHABLE_NOTIFICATION = 'desktop-unreachable';

  /** One notice per burst: a page of downloads falls back together. */
  let unreachableNotifiedAt = 0;
  async function notifyDesktopUnreachable(): Promise<void> {
    const now = Date.now();
    if (now - unreachableNotifiedAt < 30_000) return;
    unreachableNotifiedAt = now;
    try {
      await browser.notifications.create(DESKTOP_UNREACHABLE_NOTIFICATION, {
        type: 'basic',
        iconUrl: NOTIFICATION_ICON,
        title: bgI18n.t('notification_desktop_unreachable_title', 'Downloading in the browser'),
        message: bgI18n.t(
          'notification_desktop_unreachable_body',
          'Rayburst did not respond in time, so the browser kept this download.',
        ),
      });
    } catch (error) {
      logWarn('notification_failed', 'Fallback notification could not be shown', {
        error: errorMessage(error),
      });
    }
  }

  async function suggestDesktopLink(): Promise<void> {
    try {
      if ((await loadDesktopMemory()).linkSuggested) return;
      await updateDesktopMemory({ linkSuggested: true });
      await browser.notifications.create(DESKTOP_LINK_NOTIFICATION, {
        type: 'basic',
        iconUrl: NOTIFICATION_ICON,
        title: bgI18n.t('popup_launch_failed_title', 'Could not start Rayburst'),
        message: bgI18n.t(
          'notification_desktop_link_body',
          'Click to let the browser start Rayburst through a link instead.',
        ),
      });
    } catch (error) {
      logWarn('notification_failed', 'Start suggestion could not be shown', {
        error: errorMessage(error),
      });
    }
  }

  // The notification offers the fallback; clicking it is the consent.
  browser.notifications.onClicked.addListener((id) => {
    if (id !== DESKTOP_LINK_NOTIFICATION) return;
    void browser.notifications.clear(id);
    void ensureConfigLoaded()
      .then(() =>
        updateSettings({ desktopUnavailable: { ...settings.desktopUnavailable, openLink: true } }),
      )
      .catch((error) => {
        logWarn('config_load_failed', 'The link fallback could not be turned on', {
          error: errorMessage(error),
        });
      });
  });

  // ─── Orchestrator ─────────────────────────────────────

  /**
   * Chromium cannot resume a download whose filename is still held, and the
   * download stays paused once the filename is released. Resume it as soon as
   * the browser allows. Firefox reports a paused download as interrupted
   * (#107), so whether it can resume decides, not its state.
   */
  async function resumeDownload(id: number): Promise<void> {
    let settled = false;
    const settle = async () => {
      const [item] = await browser.downloads.search({ id });
      // Still held: a later change makes it resumable.
      if (settled || (item?.state === 'in_progress' && !item.canResume)) return;
      settled = true;
      browser.downloads.onChanged.removeListener(listener);
      if (!item?.canResume) return;
      await browser.downloads.resume(id).catch((error: unknown) => {
        logWarn('download_restore_failed', 'Browser download could not be resumed', {
          downloadId: id,
          error: errorMessage(error),
        });
      });
    };
    // Listen before looking, so the change cannot slip in between.
    const listener = (delta: Browser.downloads.DownloadDelta) => {
      if (delta.id !== id) return;
      settle().catch((error: unknown) => {
        logWarn('download_restore_failed', 'Browser download could not be resumed', {
          downloadId: id,
          error: errorMessage(error),
        });
      });
    };
    browser.downloads.onChanged.addListener(listener);
    await settle();
  }

  const browserBypass = new BrowserBypass();
  const orchestrator = new DownloadOrchestrator({
    extensionId: browser.runtime.id,
    downloads: {
      cancel: (id) => browser.downloads.cancel(id),
      erase: (query) => browser.downloads.erase(query).then(() => {}),
      pause: (id) => browser.downloads.pause(id),
      resume: resumeDownload,
    },
    onDesktopUnreachable: () => void notifyDesktopUnreachable(),
    onAdded: () => {
      if (import.meta.env.FIREFOX || !settings.showPopupAfterHandoff) return;
      // Chrome 127+; without a focused window the browser declines.
      browser.action.openPopup().catch((error: unknown) => {
        logInfo('popup_not_shown', 'The popup could not be shown', { error: errorMessage(error) });
      });
    },
    cookies: {
      getAll: async (details) => {
        const granted = await hasCookieForwardingAccess().catch((e) => {
          logWarn('permission_check_failed', 'Cookie permission check failed', {
            permission: 'cookies',
            error: errorMessage(e),
          });
          return false;
        });
        if (!granted) return [];
        const { tabId, frameId, incognito, ...query } = details;
        // A private window or a Firefox container has its own cookie store; a
        // request's cookies come from the store of its tab. A private
        // download whose store is unknown gets none rather than the ordinary
        // profile's.
        if (!query.storeId) {
          query.storeId = await tabCookieStoreId(tabId);
          if (!query.storeId && incognito) return [];
        }
        if (
          !import.meta.env.FIREFOX &&
          tabId !== undefined &&
          tabId >= 0 &&
          typeof browser.cookies.getPartitionKey === 'function'
        ) {
          return partitionedTabCookies(query, { tabId, frameId });
        }
        return browser.cookies.getAll(query);
      },
    },
    diagnosticLog: {
      append: diagnosticLog.append,
    },
    getSettings: () => settings,
    getSiteRules: () => siteRules,
    isBypassed: (urls) => browserBypass.matches(urls),
    duplicateGuard: duplicateDownloadGuard,
    desktopClient,
    activateDesktop: (timeoutMs) =>
      activateDesktopAndWait({
        activate: () => activateDesktopApp(true),
        checkReady: () => desktopClient.checkReady(),
        isRunning: () => desktopClient.isRunning(),
        isFatalReadinessError: (error) =>
          error instanceof ApiAuthError ||
          error instanceof ApiCompatibilityError ||
          error instanceof ApiEngineError,
        maxWaitMs: timeoutMs,
      }),
    onDuplicateBlocked: () => {
      const payload = buildDuplicateDownloadNotification(
        bgI18n.t('notification_duplicate_guard_title', 'Task submitted'),
        bgI18n.t('notification_duplicate_guard_body', 'Duplicate request skipped'),
      );
      try {
        void Promise.resolve(browser.notifications.create(payload.id, payload.options)).catch(
          (error) => {
            logWarn('notification_failed', 'Duplicate notification could not be shown', {
              error: errorMessage(error),
            });
          },
        );
      } catch (error) {
        logWarn('notification_failed', 'Duplicate notification could not be shown', {
          error: errorMessage(error),
        });
      }
    },
  });

  // ─── webRequest Listeners ─────────────────────────────

  const ALL_HTTP_URLS = ['http://*/*', 'https://*/*'];

  async function handleFirefoxResponseTakeover(candidate: DownloadCandidate): Promise<boolean> {
    await ensureConfigLoaded();
    const match = requestHeaderContexts.download(candidate);
    return orchestrator.handleFirefoxResponseTakeover({
      ...candidate,
      url: match.originalUrl ?? candidate.url,
      requestHeaderContext: match.context,
      requestMethod: match.method,
      requestHeaderMatchReason: settings.forwardRequestHeaders
        ? match.reason
        : ('disabled' as const),
    });
  }

  /** Firefox holds the original response until durable handoff completes. */
  function registerFirefoxResponseInterception(): void {
    if (!import.meta.env.FIREFOX) return;
    try {
      // WXT uses Chromium's synchronous listener type; Firefox natively accepts
      // a Promise<BlockingResponse> and holds the original response until it settles.
      type HeadersDetails = Parameters<
        Parameters<typeof browser.webRequest.onHeadersReceived.addListener>[0]
      >[0];
      const event = browser.webRequest.onHeadersReceived as unknown as {
        addListener(
          listener: (details: HeadersDetails) => Promise<Browser.webRequest.BlockingResponse>,
          filter: Browser.webRequest.RequestFilter,
          extras: string[],
        ): void;
      };
      event.addListener(
        async (details) => {
          const parsed = parseFirefoxDownloadResponse(details);
          if (!parsed) return {};
          try {
            return { cancel: await handleFirefoxResponseTakeover(parsed) };
          } catch (error) {
            logError('download_handler_failed', 'Firefox response handoff failed', {
              error: errorMessage(error),
            });
            return {};
          }
        },
        { urls: ALL_HTTP_URLS, types: ['main_frame', 'sub_frame'] },
        ['blocking', 'responseHeaders'],
      );
    } catch (e) {
      logWarn('firefox_interception_failed', 'Firefox response interception is unavailable', {
        error: errorMessage(e),
      });
    }
  }

  registerFirefoxResponseInterception();
  startMediaBackground({
    duplicateGuard: duplicateDownloadGuard,
    client: desktopClient,
    ensureConfig: ensureConfigLoaded,
    settings: () => settings,
    siteRules: () => siteRules,
    connection: () => connectionConfig,
    requestHeaders: requestHeaderContexts,
    sendFile: async (candidate) => {
      const context = fileRequestContext(candidate, settings);
      const result = await orchestrator.sendUrl(candidate.url, context.referer ?? '', {
        source: 'media',
        headerContext: context,
        filename: mediaFileName(candidate, settings.mediaDiscovery.nameFrom),
      });
      if (result === 'duplicate-blocked') throw new MediaApiError('duplicate_blocked');
      return true;
    },
    onError: (error) =>
      logWarn('media_discovery_failed', 'Media discovery could not update its session', {
        error: errorMessage(error),
      }),
    onDownloadError: (candidateId, error) =>
      logWarn('download_delivery_failed', 'Media download could not be submitted', {
        candidateId,
        error,
      }),
    activate: () =>
      activateDesktopAndWait({
        activate: () => activateDesktopApp(true),
        checkReady: () => desktopClient.checkReady(),
        isRunning: () => desktopClient.isRunning(),
        isFatalReadinessError: (error) =>
          error instanceof ApiAuthError ||
          error instanceof ApiCompatibilityError ||
          error instanceof ApiEngineError,
        maxWaitMs: settings.desktopUnavailable.startupTimeoutSeconds * 1000,
      }),
  });

  // ─── Download Interception ────────────────────────────

  function createBrowserDownloadItem(
    item: Browser.downloads.DownloadItem,
    filenameSource?: 'browser-determined',
  ) {
    const identity = { url: item.url, finalUrl: item.finalUrl || item.url };
    const match = requestHeaderContexts.download(identity);
    return {
      id: item.id,
      url: match.originalUrl ?? item.url,
      finalUrl: identity.finalUrl,
      filename: item.filename || '',
      ...(filenameSource ? { filenameSource } : {}),
      fileSize: item.fileSize ?? -1,
      totalBytes: item.totalBytes ?? item.fileSize ?? -1,
      mime: item.mime || '',
      byExtensionId: item.byExtensionId,
      incognito: item.incognito,
      state: item.state || 'in_progress',
      referrer: item.referrer || '',
      requestHeaderContext: match.context,
      requestMethod: match.method,
      requestHeaderMatchReason: settings.forwardRequestHeaders
        ? match.reason
        : ('disabled' as const),
    };
  }

  async function handleFirefoxCreatedDownload(item: Browser.downloads.DownloadItem): Promise<void> {
    await ensureConfigLoaded();
    await orchestrator.handleFirefoxCreatedDownload(createBrowserDownloadItem(item));
  }

  async function handleChromiumTakeover(item: Browser.downloads.DownloadItem): Promise<boolean> {
    await ensureConfigLoaded();
    return orchestrator.handleChromiumTakeover(
      createBrowserDownloadItem(item, 'browser-determined'),
    );
  }

  // Downloads other extensions start reach the filter, which honors the
  // other-extensions scope; this extension's own browser fallbacks never do.
  function isPotentialChromiumDownload(item: Browser.downloads.DownloadItem): boolean {
    if (item.state !== 'in_progress' || item.byExtensionId === browser.runtime.id) return false;
    let protocol = 'unknown';
    try {
      protocol = new URL(item.url).protocol;
    } catch {
      // Logged below as an unknown scheme.
    }
    if (['http:', 'https:'].includes(protocol)) return true;
    // A page-made blob or data download cannot be fetched again elsewhere; say
    // so when such a download would otherwise have been taken over (#121).
    if (settings.enabled && settings.interceptionScope.browserDownloads)
      logInfo('download_skipped', 'Download was skipped by the filter', {
        stage: 'scheme',
        scheme: protocol,
        mime: item.mime || '',
      });
    return false;
  }

  function logDownloadHandlerError(item: Browser.downloads.DownloadItem, error: unknown): void {
    logError('download_handler_failed', 'Download handler failed', {
      url: item.url,
      mime: item.mime || '',
      error: errorMessage(error),
    });
  }

  if (import.meta.env.FIREFOX) {
    browser.downloads.onCreated.addListener((item) => {
      void handleFirefoxCreatedDownload(item).catch((error) => {
        logDownloadHandlerError(item, error);
      });
    });
  } else {
    // Registered synchronously so a download can wake the worker. Chromium
    // drops the filenames other extensions pass to downloads.download() while
    // any extension listens here, so the listener exists only while
    // interception is enabled.
    browser.downloads.onDeterminingFilename.addListener(determineFilename);
  }

  function determineFilename(
    item: Browser.downloads.DownloadItem,
    suggest: () => void,
  ): true | undefined {
    if (!isPotentialChromiumDownload(item)) return undefined;
    if (
      configLoaded &&
      !orchestrator.shouldClaimChromiumDownload(
        createBrowserDownloadItem(item, 'browser-determined'),
      )
    ) {
      return undefined;
    }

    return holdChromiumDownload(
      () => handleChromiumTakeover(item),
      (error) => logDownloadHandlerError(item, error),
      suggest,
      () =>
        logWarn(
          'download_handoff_deadline',
          'The browser named the download before Rayburst answered',
          {
            downloadId: item.id,
            stage: orchestrator.handoffStage(item.id) ?? 'start',
          },
        ),
    );
  }

  function syncFilenameListener(): void {
    if (import.meta.env.FIREFOX) return;
    const event = browser.downloads.onDeterminingFilename;
    if (!settings.enabled) event.removeListener(determineFilename);
    else if (!event.hasListener(determineFilename)) event.addListener(determineFilename);
  }

  // ─── Context Menu ─────────────────────────────────────

  function contextMenuTitle(): string {
    return bgI18n.t('context_menu_download', 'Download with Rayburst');
  }

  function registerContextMenu(): void {
    // Menu entries survive a worker restart, and updating one can fail while
    // the browser still restores it. Replace the entry instead.
    void browser.contextMenus.removeAll().then(() =>
      browser.contextMenus.create(
        {
          id: CONTEXT_MENU_ID,
          title: contextMenuTitle(),
          contexts: CONTEXT_MENU_CONTEXTS as unknown as [Browser.contextMenus.ContextType],
        },
        () => {
          const error = browser.runtime.lastError;
          const message = error?.message ?? '';
          if (message) {
            logWarn('context_menu_failed', 'Context menu could not be registered', {
              error: message,
            });
          }
        },
      ),
    );
  }

  browser.contextMenus.onClicked.addListener((info) => {
    const rawUrl = extractContextMenuUrl(info);
    if (!rawUrl) return;

    void ensureConfigLoaded().then(async () => {
      try {
        await orchestrator.sendUrl(rawUrl, info.pageUrl ?? '', { source: 'context-menu' });
      } catch {
        // The orchestrator records the terminal delivery failure.
      }
    });
  });

  // ─── External Protocol Links (from content script) ────

  interface ExternalProtocolMessage {
    type: 'HANDLE_EXTERNAL_PROTOCOL';
    url: string;
    protocol: ExternalProtocol;
  }

  function parseExternalProtocolMessage(msg: unknown): ExternalProtocolMessage | null {
    if (msg == null || typeof msg !== 'object') return null;
    const raw = msg as Record<string, unknown>;
    if (raw.type !== 'HANDLE_EXTERNAL_PROTOCOL') return null;
    if (typeof raw.url !== 'string') return null;
    if (typeof raw.protocol !== 'string' || !isExternalProtocol(raw.protocol)) return null;
    return { type: 'HANDLE_EXTERNAL_PROTOCOL', url: raw.url, protocol: raw.protocol };
  }

  async function handleExternalProtocol(
    msg: ExternalProtocolMessage,
  ): Promise<{ disposition: 'handled' | 'browser' }> {
    await ensureConfigLoaded();
    if (!settings.enabled || !settings.interceptionScope[msg.protocol]) {
      return { disposition: 'browser' };
    }

    const browserMode = settings.desktopUnavailable.action === 'browser';
    if (browserMode && !(await desktopClient.isReady())) {
      logWarn('download_restored_to_browser', 'Browser retained the protocol link', {
        url: msg.url,
        protocol: msg.protocol,
        reason: 'desktop-unavailable',
        mode: 'continued',
      });
      return { disposition: 'browser' };
    }

    try {
      await orchestrator.sendUrl(msg.url, '', {
        source: 'external-protocol',
        allowActivation: !browserMode,
      });
      return { disposition: 'handled' };
    } catch {
      // The orchestrator records the terminal delivery failure.
      return { disposition: browserMode ? 'browser' : 'handled' };
    }
  }

  async function handleDesktopOpen(): Promise<DesktopActionResponse> {
    try {
      await activateDesktopApp(false);
      return { ok: true };
    } catch (error) {
      const code = error instanceof DesktopActivationError ? error.code : 'unknown';
      const cause = error instanceof DesktopActivationError ? error.cause : undefined;
      const nativeError =
        cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
      logError('desktop_activation_failed', 'Rayburst could not be activated', {
        source: 'popup',
        reason: code,
        ...(nativeError ? { nativeError } : {}),
      });
      return { ok: false, error: code };
    }
  }

  async function handleDesktopStart(): Promise<DesktopActionResponse> {
    await ensureConfigLoaded();
    try {
      const ready = await activateDesktopAndWait({
        activate: () => activateDesktopApp(false),
        checkReady: () => desktopClient.checkReady(),
        isFatalReadinessError: (error) =>
          error instanceof ApiAuthError ||
          error instanceof ApiCompatibilityError ||
          error instanceof ApiEngineError,
        maxWaitMs: settings.desktopUnavailable.startupTimeoutSeconds * 1000,
      });
      if (ready) return { ok: true };

      logError('desktop_activation_failed', 'Rayburst did not become ready', {
        source: 'popup',
        reason: 'readiness-timeout',
      });
      return { ok: false, error: 'readiness_timeout' };
    } catch (error) {
      if (error instanceof ApiCompatibilityError) {
        logWarn('desktop_incompatible', 'The connected desktop is not supported', {
          source: 'popup',
          version: error.version ?? '',
          reason: error.name,
        });
        return { ok: false, error: error.name };
      }
      if (error instanceof ApiEngineError) return { ok: false, error: error.name };
      const authFailure = error instanceof ApiAuthError;
      const code =
        error instanceof DesktopActivationError
          ? error.code
          : authFailure
            ? 'api_auth_failed'
            : 'unknown';
      const cause = error instanceof DesktopActivationError ? error.cause : undefined;
      const nativeError =
        cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
      logError(
        authFailure ? 'api_auth_failed' : 'desktop_activation_failed',
        authFailure ? 'Rayburst rejected the API credentials' : 'Rayburst could not be started',
        { source: 'popup', reason: code, ...(nativeError ? { nativeError } : {}) },
      );
      return { ok: false, error: code };
    }
  }

  async function handleDesktopCommand(
    action: 'pause-all' | 'resume-all',
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    await ensureConfigLoaded();
    try {
      if (action === 'pause-all') await desktopClient.pauseAll();
      else await desktopClient.resumeAll();
      return { ok: true };
    } catch (error) {
      if (error instanceof ApiEngineError) return { ok: false, error: error.name };
      const authFailure = error instanceof ApiAuthError;
      logError(
        authFailure ? 'api_auth_failed' : 'api_unreachable',
        authFailure
          ? 'Rayburst rejected the API credentials'
          : 'Rayburst could not complete the requested action',
        { source: 'popup', action, error: errorMessage(error) },
      );
      return { ok: false, error: errorMessage(error) };
    }
  }

  browser.runtime.onMessage.addListener(
    respondWith((msg) => {
      if (msg === null || typeof msg !== 'object') return undefined;
      if ('type' in msg && msg.type === 'OPEN_DESKTOP') return handleDesktopOpen();
      if ('type' in msg && msg.type === 'START_DESKTOP') return handleDesktopStart();
      if ('type' in msg && msg.type === 'CLEAR_DIAGNOSTICS') {
        return ensureConfigLoaded()
          .then(() => diagnosticLog.clear())
          .then(() => ({ ok: true as const }));
      }
      if ('type' in msg && msg.type === 'GET_DIAGNOSTICS') {
        return ensureConfigLoaded()
          .then(() => diagnosticLog.initialize())
          .then(() => ({
            ok: true as const,
            events: diagnosticLog.getAll(),
          }));
      }
      if ('type' in msg && msg.type === 'PAUSE_ALL') return handleDesktopCommand('pause-all');
      if ('type' in msg && msg.type === 'RESUME_ALL') return handleDesktopCommand('resume-all');
      const bypassUrl = parseBypassMessage(msg);
      if (bypassUrl !== null) {
        browserBypass.add(bypassUrl);
        return Promise.resolve({ ok: true as const });
      }
      const protocolMessage = parseExternalProtocolMessage(msg);
      return protocolMessage ? handleExternalProtocol(protocolMessage) : undefined;
    }),
  );

  // ─── Storage Sync ─────────────────────────────────────

  // Session writes are the media catalogue; listening to them would copy it here each time.
  browser.storage.local.onChanged.addListener((changes) => {
    if (changes.connection?.newValue) {
      connectionConfig = parseConnectionConfig(changes.connection.newValue);
      desktopClient.updateConfig(connectionConfig);
    }
    if (changes.settings?.newValue) {
      settings = parseDownloadSettings(changes.settings.newValue);
      applyDownloadBarPreferenceSafely();
      syncFilenameListener();
    }
    if (changes.siteRules?.newValue) {
      siteRules = parseSiteRules(changes.siteRules.newValue);
    }
    if (changes.uiPrefs?.newValue) {
      bgI18n.setLocale(effectiveLocale(parseUiPrefs(changes.uiPrefs.newValue).locale));
      void browser.contextMenus
        .update(CONTEXT_MENU_ID, { title: contextMenuTitle() })
        .catch((error) => {
          logWarn('context_menu_failed', 'Context menu title could not be updated', {
            error: errorMessage(error),
          });
        });
    }
    if (changes.diagnostics?.newValue) {
      diagnosticLog.setMaxEvents(parseDiagnosticSettings(changes.diagnostics.newValue).maxEvents);
    }
  });

  // ─── Lifecycle ────────────────────────────────────────

  browser.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'install') {
      logInfo('extension_installed', 'Extension installed');
    } else if (details.reason === 'update') {
      logInfo('extension_updated', 'Extension was updated', {
        previousVersion: details.previousVersion ?? 'unknown',
        currentVersion: browser.runtime.getManifest().version,
      });
    }
  });

  browser.permissions.onAdded?.addListener((permissions) => {
    logInfo('permission_granted', 'Browser permissions were granted', {
      permissions: permissions.permissions?.join(', ') ?? '',
      origins: permissions.origins?.join(', ') ?? '',
    });
  });

  browser.permissions.onRemoved?.addListener((permissions) => {
    logWarn('permission_revoked', 'Browser permissions were revoked', {
      permissions: permissions.permissions?.join(', ') ?? '',
      origins: permissions.origins?.join(', ') ?? '',
    });
  });

  void ensureConfigLoaded().then(async () => {
    await diagnosticLog.initialize();
    registerContextMenu();
    applyDownloadBarPreferenceSafely();
    // Version 2 journaled handoffs, credentials included; nothing reads them now.
    const entries = await browser.storage.local.get(null);
    const stale = Object.keys(entries).filter((key) => key.startsWith('pending-download:'));
    if (stale.length) await browser.storage.local.remove(stale);
  });
});
