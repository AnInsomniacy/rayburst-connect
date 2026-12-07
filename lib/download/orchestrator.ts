/**
 * Central download interception orchestrator.
 *
 * Automatic flow (Chromium takeover / Firefox response / Firefox fallback):
 *   filter → duplicate guard → unavailable policy → verify-and-add over HTTP.
 *   The browser holds its download until the desktop answers. `accepted`
 *   (the confirmation shows), `added` and `cancelled` release it; a fallback
 *   answer, an error or a lost answer lets the browser continue, so a
 *   download is never lost.
 *
 * Explicit flow (context menu, protocol links):
 *   submit over HTTP → activate Rayburst → retry over HTTP.
 */
import { withDeadline } from '@/lib/deadline';
import type { DownloadSettings, SiteRule } from '@/lib/schema';
import type { DiagnosticInput } from '@/lib/diagnostics';
import { ApiAuthError, ApiCompatibilityError, type DesktopApiClient } from '@/lib/api';
import {
  candidateExtension,
  createFilterPipeline,
  evaluateFilterPipeline,
  type FilterContext,
} from './filter';
import { extractFilenameFromUrl, isCookieCollectableUrl } from './url';
import type { RequestHeaderContext, RequestHeaderMatchReason } from './request-context';
import type {
  DuplicateDownloadGuard,
  DuplicateDownloadInput,
  DuplicateDownloadReservation,
} from './duplicate-guard';

// ─── Types ──────────────────────────────────────────────

export interface OrchestratorDeps {
  downloads: {
    cancel: (id: number) => Promise<void>;
    erase: (query: { id: number }) => Promise<void>;
    pause: (id: number) => Promise<void>;
    resume: (id: number) => Promise<void>;
  };
  cookies: {
    getAll: (details: {
      url: string;
      storeId?: string;
      tabId?: number;
      frameId?: number;
      /** A private download never borrows the ordinary profile's cookies. */
      incognito?: boolean;
    }) => Promise<Array<{ name: string; value: string }>>;
  };
  diagnosticLog: { append: (event: DiagnosticInput) => void };
  getSettings: () => DownloadSettings;
  getSiteRules: () => SiteRule[];
  /** Whether the user Alt-clicked one of these URLs moments ago. */
  isBypassed?: (urls: string[]) => boolean;
  duplicateGuard: DuplicateDownloadGuard;
  /** Primary submission path when the desktop app and engine are ready. */
  desktopClient: DesktopApiClient;
  /**
   * Activate the desktop app through Native Messaging and wait for its HTTP API.
   * Returns true when the desktop app and engine became ready within the timeout.
   */
  activateDesktop: (timeoutMs: number) => Promise<boolean>;
  onDuplicateBlocked: () => void;
  /** Rayburst added an intercepted download without asking. */
  onAdded?: () => void;
  /** Rayburst could not be reached in time, so the browser kept the download. */
  onDesktopUnreachable?: () => void;
  /** This extension's ID; its own browser fallback downloads are never taken over. */
  extensionId?: string;
}

/** Download data shared by browser downloads and Firefox response interception. */
export interface DownloadCandidate {
  url: string;
  finalUrl: string;
  filename: string;
  fileSize: number;
  totalBytes: number;
  mime: string;
  incognito?: boolean;
  filenameSource?: 'browser-determined' | 'content-disposition';
  byExtensionId?: string;
  referrer?: string;
  requestHeaderContext?: RequestHeaderContext;
  requestHeaderMatchReason?: RequestHeaderMatchReason | 'disabled';
  /** Method of the request that delivers the file, when it is known. */
  requestMethod?: string;
}

/** Shape of a browser DownloadItem as received from chrome.downloads events. */
export interface DownloadItem extends DownloadCandidate {
  id: number;
  state: string;
}

/** Everything needed to submit one download to the desktop app. */
interface DownloadJob {
  url: string;
  finalUrl?: string;
  referer: string;
  cookie: { value: string; source: string };
  filenameHint?: string;
  filenameSource: string;
  headerContext?: RequestHeaderContext;
  headerMatchReason?: RequestHeaderMatchReason | 'disabled';
  source: DownloadSource;
  /** What the browser received, for the desktop's verification. */
  verify?: { mime: string; size: number };
}

interface SendOptions {
  allowActivation: boolean;
}

type DeliveryFailureReason =
  | 'desktop-unavailable'
  | 'desktop-not-running'
  | 'api-auth-failed'
  | 'api-incompatible'
  | 'api-unreachable'
  | 'desktop-activation-disabled'
  | 'desktop-activation-timeout'
  | 'desktop-activation-failed'
  | 'desktop-routing-failed'
  | 'desktop-fallback';

/**
 * Failures the user should hear about: the browser kept a download it was
 * meant to hand over. A desktop that answered with a fallback explains itself,
 * and a closed desktop under "Use Browser" is the fallback the user chose.
 */
const UNREACHABLE_REASONS: ReadonlySet<DeliveryFailureReason> = new Set([
  'desktop-unavailable',
  'api-unreachable',
  'desktop-activation-timeout',
  'desktop-activation-failed',
]);

type Readiness = { ok: true } | { ok: false; reason: DeliveryFailureReason; error?: string };

type DeliveryResult =
  | { ok: true; action: 'accepted' | 'added' | 'cancelled' }
  | { ok: false; reason: DeliveryFailureReason; error?: string };

type DownloadSource =
  | 'chromium-download'
  | 'firefox-download'
  | 'firefox-response'
  | 'context-menu'
  | 'external-protocol'
  | 'media';

interface SendUrlOptions {
  source: Extract<DownloadSource, 'context-menu' | 'external-protocol' | 'media'>;
  headerContext?: RequestHeaderContext;
  filename?: string;
  allowActivation?: boolean;
}

// Downloads the user switched off, or left out of the interception scope, and
// those this extension started need no record: logging them would push useful
// entries out of the journal. Every other skip leaves a reason (#121).
const SILENT_SKIP_STAGES = new Set(['enabled', 'self-trigger', 'interception-scope']);

/** The scheme alone: a blob or data link can be long and carries page content. */
function schemeOf(url: string): string {
  return /^[a-z][a-z0-9+.-]*:/i.exec(url)?.[0] ?? 'unknown';
}

/** How long pausing a browser download may take before the handoff goes on. */
export const PAUSE_DEADLINE_MS = 3_000;

/** The step a browser download's handoff is at. */
export type HandoffStage = 'pause' | 'desktop' | 'request' | 'send' | 'release';

/** Browser names are already decoded text. The engine owns final path policy. */
function filenameHint(value: string): string | undefined {
  return value.trim().replace(/^.*[/\\]/, '') || undefined;
}

// ─── Orchestrator ───────────────────────────────────────

export class DownloadOrchestrator {
  private readonly filterStages;
  /** Open handoffs of browser downloads, for a report when one runs out of time (#108). */
  private readonly stages = new Map<number, HandoffStage>();
  constructor(private readonly deps: OrchestratorDeps) {
    this.filterStages = createFilterPipeline(
      () => deps.getSiteRules(),
      (urls) => deps.isBypassed?.(urls) ?? false,
      deps.extensionId,
    );
  }

  /** Where the handoff of browser download `id` is, while it is open. */
  handoffStage(id: number): HandoffStage | undefined {
    return this.stages.get(id);
  }

  /** Pauses a browser download; a pause that hangs does not hold the handoff. */
  private async pause(item: DownloadItem): Promise<void> {
    this.stages.set(item.id, 'pause');
    const paused = await withDeadline(
      this.deps.downloads.pause(item.id).then(() => true),
      PAUSE_DEADLINE_MS,
      () => false,
    );
    if (!paused) {
      this.log(
        'download_pause_slow',
        'Browser download did not pause in time',
        { downloadId: item.id },
        'warn',
      );
    }
  }

  async handleFirefoxCreatedDownload(item: DownloadItem): Promise<boolean> {
    if (item.state !== 'in_progress' || !this.evaluateCandidate(item)) return false;
    try {
      await this.pause(item);
    } catch (error) {
      this.stages.delete(item.id);
      this.logBrowserFallback(item, 'pause-failed', 'continued', errorMessage(error));
      return false;
    }
    return this.handOverPaused(item, 'firefox-download');
  }

  async handleChromiumTakeover(item: DownloadItem): Promise<boolean> {
    if (item.state !== 'in_progress' || !this.evaluateCandidate(item)) return false;
    // Holding the filename does not stop the transfer. Pause it so the browser
    // does not download while the desktop dialog waits for the user.
    try {
      await this.pause(item);
    } catch (error) {
      // The file cannot complete before its filename is set. Hand it over as is.
      this.log(
        'download_pause_failed',
        'Browser download could not be paused',
        { downloadId: item.id, error: errorMessage(error) },
        'warn',
      );
      try {
        return await this.handleBrowserDownload(item, 'chromium-download');
      } finally {
        this.stages.delete(item.id);
      }
    }
    return this.handOverPaused(item, 'chromium-download');
  }

  /** The browser resumes its paused download unless the desktop took it. */
  private async handOverPaused(item: DownloadItem, source: DownloadSource): Promise<boolean> {
    try {
      const claimed = await this.handleBrowserDownload(item, source);
      if (!claimed) {
        this.stages.set(item.id, 'release');
        await this.deps.downloads.resume(item.id);
      }
      return claimed;
    } catch (error) {
      await this.deps.downloads.resume(item.id);
      throw error;
    } finally {
      this.stages.delete(item.id);
    }
  }

  private async handleBrowserDownload(
    item: DownloadItem,
    source: DownloadSource,
  ): Promise<boolean> {
    if (item.state !== 'in_progress') return false;
    if (!(await this.handleCandidate(item, source))) return false;
    // The desktop owns the download, or the user declined it there.
    await this.cancelBrowserDownload(item.id);
    return true;
  }

  shouldClaimChromiumDownload(item: DownloadItem): boolean {
    return item.state === 'in_progress' && this.evaluateCandidate(item) !== null;
  }

  async handleFirefoxResponseTakeover(item: DownloadCandidate): Promise<boolean> {
    // The browser may learn the filename after this response. Do not apply the
    // unknown-file action before an exclusion rule can inspect native metadata.
    if (
      this.deps.getSettings().fileExtensionRule.enabled &&
      !candidateExtension({ ...item, mimeType: item.mime })
    )
      return false;
    return this.handleCandidate(item, 'firefox-response');
  }

  private async handleCandidate(item: DownloadCandidate, source: DownloadSource): Promise<boolean> {
    const candidate = this.evaluateCandidate(item);
    if (!candidate) return false;
    const duplicate = this.reserveDuplicate(item);
    if (duplicate.blocked) {
      this.reportDuplicate(item.finalUrl || item.url, duplicate.shouldNotify);
      // The first request holds the reservation until the desktop has it; had
      // it failed, it would have gone back to the browser and released it.
      // This copy is not needed in either place.
      return true;
    }
    const stage = (next: HandoffStage) => {
      if ('id' in item && typeof item.id === 'number') this.stages.set(item.id, next);
    };
    stage('desktop');
    const readiness = await this.prepareDesktop(this.deps.getSettings());
    if (!readiness.ok) {
      this.deps.duplicateGuard.release(duplicate.reservation);
      this.logBrowserFallback(item, readiness.reason, 'continued', readiness.error);
      if (UNREACHABLE_REASONS.has(readiness.reason)) this.deps.onDesktopUnreachable?.();
      return false;
    }
    stage('request');
    const job = await this.buildJob(item, candidate.tabUrl, source);
    stage('send');
    const delivery = await this.sendToDesktop(job, { allowActivation: false });
    if (delivery.ok) {
      if (delivery.action === 'cancelled') this.deps.duplicateGuard.release(duplicate.reservation);
      if (delivery.action === 'added') this.deps.onAdded?.();
      return true;
    }
    this.deps.duplicateGuard.release(duplicate.reservation);
    this.logBrowserFallback(item, delivery.reason, 'continued', delivery.error);
    if (UNREACHABLE_REASONS.has(delivery.reason)) this.deps.onDesktopUnreachable?.();
    return false;
  }

  shouldClaimFirefoxResponse(item: DownloadCandidate): boolean {
    return this.evaluateCandidate(item) !== null;
  }

  /**
   * Send a URL to the desktop app (context menu, protocol links).
   *
   * @returns 'routed-to-desktop' or 'duplicate-blocked'.
   * @throws when no routing path succeeded.
   */
  async sendUrl(
    url: string,
    tabUrl: string,
    options: SendUrlOptions,
  ): Promise<'routed-to-desktop' | 'duplicate-blocked'> {
    const extracted = options.filename || extractFilenameFromUrl(url) || '';
    const name = filenameHint(extracted);
    const displayName = name || url.split('/').pop() || 'download';

    const duplicate = this.reserveDuplicate({
      url,
      finalUrl: url,
      filename: displayName,
      fileSize: -1,
      totalBytes: -1,
      mime: '',
    });
    if (duplicate.blocked) {
      this.reportDuplicate(url, duplicate.shouldNotify);
      return 'duplicate-blocked';
    }

    const delivery = await this.sendToDesktop(
      {
        url,
        referer: tabUrl,
        cookie:
          options.source === 'media'
            ? { value: options.headerContext?.cookie ?? '', source: 'request' }
            : await this.resolveCookieHeader(url, options.headerContext),
        headerContext: options.headerContext,
        filenameHint: name,
        filenameSource: 'url',
        source: options.source,
      },
      { allowActivation: options.allowActivation ?? true },
    );
    if (!delivery.ok || delivery.action === 'cancelled')
      this.deps.duplicateGuard.release(duplicate.reservation);
    if (!delivery.ok) {
      this.log(
        delivery.reason === 'api-auth-failed' ? 'api_auth_failed' : 'download_delivery_failed',
        delivery.reason === 'api-auth-failed'
          ? 'Rayburst rejected the API credentials'
          : 'Download could not be delivered to Rayburst',
        {
          url,
          source: options.source,
          reason: delivery.reason,
          ...(delivery.error ? { error: delivery.error } : {}),
        },
        'error',
      );
      throw new Error(delivery.reason);
    }

    return 'routed-to-desktop';
  }

  // ─── Candidate Evaluation ─────────────────────────────

  private evaluateCandidate(item: DownloadCandidate): { tabUrl: string } | null {
    const tabUrl = item.requestHeaderContext?.referer || item.referrer || '';
    const ctx: FilterContext = {
      url: item.url,
      finalUrl: item.finalUrl,
      filename: item.filename,
      fileSize: item.fileSize,
      totalBytes: item.totalBytes,
      mimeType: item.mime,
      tabUrl,
      byExtensionId: item.byExtensionId,
      requestMethod: item.requestMethod ?? item.requestHeaderContext?.method,
      incognito: item.incognito,
    };
    const { verdict, stageName } = evaluateFilterPipeline(
      ctx,
      this.deps.getSettings(),
      this.filterStages,
    );

    if (verdict === 'skip' && !SILENT_SKIP_STAGES.has(stageName ?? '')) {
      this.log('download_skipped', 'Download was skipped by the filter', {
        ...(stageName === 'scheme' ? { scheme: schemeOf(item.url) } : { url: item.url }),
        stage: stageName ?? 'unknown',
        mime: item.mime,
        tabUrl,
      });
    }
    return verdict === 'skip' ? null : { tabUrl };
  }

  // ─── Desktop Activation ───────────────────────────────

  private async prepareDesktop(settings: DownloadSettings): Promise<Readiness> {
    if (settings.desktopUnavailable.action === 'launch')
      return this.ensureDesktopActivated(settings);
    if (await this.deps.desktopClient.isReady()) return { ok: true };
    // A desktop that answers but is not ready may be losing downloads; one
    // that does not answer is closed, which "Use Browser" covers (#119).
    return (await this.deps.desktopClient.isRunning())
      ? { ok: false, reason: 'desktop-unavailable' }
      : { ok: false, reason: 'desktop-not-running' };
  }

  /** Launch-mode activation: start the app and wait for its API. */
  private async ensureDesktopActivated(settings: DownloadSettings): Promise<Readiness> {
    const timeoutMs = settings.desktopUnavailable.startupTimeoutSeconds * 1000;

    try {
      return (await this.deps.activateDesktop(timeoutMs))
        ? { ok: true }
        : { ok: false, reason: 'desktop-activation-timeout' };
    } catch (e) {
      if (e instanceof ApiCompatibilityError) {
        return { ok: false, reason: 'api-incompatible', error: compatibilityError(e) };
      }
      return { ok: false, reason: 'desktop-activation-failed', error: errorMessage(e) };
    }
  }

  private async buildJob(
    item: DownloadCandidate,
    tabUrl: string,
    source: DownloadSource,
  ): Promise<DownloadJob> {
    const effectiveUrl = item.finalUrl || item.url;
    const filename = filenameHint(item.filename);
    const filenameSource = item.filenameSource ?? 'suggested';
    return {
      url: item.url,
      finalUrl: effectiveUrl,
      referer: tabUrl,
      cookie: await this.resolveCookieHeader(item.url, item.requestHeaderContext, item.incognito),
      filenameHint: filename,
      filenameSource,
      headerContext: item.requestHeaderContext,
      headerMatchReason: item.requestHeaderMatchReason,
      source,
      verify: { mime: item.mime, size: item.totalBytes > 0 ? item.totalBytes : item.fileSize },
    };
  }

  /**
   * Try the HTTP API, then activate Rayburst and retry over HTTP.
   */
  private async sendToDesktop(job: DownloadJob, options: SendOptions): Promise<DeliveryResult> {
    try {
      return await this.submitToDesktopApi(job);
    } catch (e) {
      if (e instanceof ApiCompatibilityError) {
        return { ok: false, reason: 'api-incompatible', error: compatibilityError(e) };
      }
      if (e instanceof ApiAuthError) {
        return { ok: false, reason: 'api-auth-failed', error: e.message };
      }
      if (!options.allowActivation) {
        return { ok: false, reason: 'api-unreachable', error: errorMessage(e) };
      }
      return this.activateAndRetry(job);
    }
  }

  /** Activate the desktop app and retry the HTTP submission. */
  private async activateAndRetry(job: DownloadJob): Promise<DeliveryResult> {
    const settings = this.deps.getSettings();
    if (settings.desktopUnavailable.action !== 'launch') {
      return { ok: false, reason: 'desktop-activation-disabled' };
    }

    try {
      const activated = await this.deps.activateDesktop(
        settings.desktopUnavailable.startupTimeoutSeconds * 1000,
      );
      if (!activated) return { ok: false, reason: 'desktop-activation-timeout' };
    } catch (e) {
      return { ok: false, reason: 'desktop-activation-failed', error: errorMessage(e) };
    }

    try {
      return await this.submitToDesktopApi(job, true);
    } catch (e) {
      if (e instanceof ApiAuthError) {
        return { ok: false, reason: 'api-auth-failed', error: e.message };
      }
      return { ok: false, reason: 'desktop-routing-failed', error: errorMessage(e) };
    }
  }

  private async submitToDesktopApi(
    job: DownloadJob,
    afterActivation = false,
  ): Promise<DeliveryResult> {
    const response = await this.deps.desktopClient.addDownload({
      filenameSource: ['browser-determined', 'content-disposition'].includes(job.filenameSource)
        ? 'browser'
        : 'suggested',
      url: job.url,
      ack: 'early',
      finalUrl: job.finalUrl || undefined,
      referer: job.referer || undefined,
      cookie: job.cookie.value || undefined,
      ...(job.filenameHint ? { filename: job.filenameHint } : {}),
      ...(job.headerContext?.userAgent ? { userAgent: job.headerContext.userAgent } : {}),
      ...(job.headerContext?.requestHeaders.length
        ? { requestHeaders: job.headerContext.requestHeaders }
        : {}),
      ...(job.verify
        ? {
            verify: true,
            ...(job.verify.mime ? { mime: job.verify.mime } : {}),
            ...(job.verify.size > 0 ? { size: job.verify.size } : {}),
          }
        : {}),
    });
    if (response.action === 'fallback')
      return { ok: false, reason: 'desktop-fallback', error: response.reason };

    this.log('download_delegated', 'Download sent to Rayburst', {
      url: job.url,
      source: job.source,
      filenameSource: job.filenameSource,
      action: response.action,
      activated: afterActivation,
      ...(response.action === 'added' && response.gid ? { gid: response.gid } : {}),
      hasCookie: job.cookie.value.length > 0,
      cookieSource: job.cookie.source,
      headerCount: job.headerContext?.requestHeaders.length ?? 0,
      headerMatchReason: job.headerMatchReason ?? (job.headerContext ? 'matched' : 'not-found'),
    });
    return { ok: true, action: response.action };
  }

  // ─── Duplicate Guard ──────────────────────────────────

  private reserveDuplicate(
    input: DuplicateDownloadInput,
  ):
    | { blocked: true; shouldNotify: boolean }
    | { blocked: false; reservation?: DuplicateDownloadReservation } {
    return this.deps.duplicateGuard.reserve(input, this.deps.getSettings().duplicateGuard);
  }

  private reportDuplicate(
    url: string,
    shouldNotify: boolean,
    extra: Record<string, string> = {},
  ): void {
    this.log('download_duplicate_blocked', 'Duplicate desktop submission was skipped', {
      url,
      shouldNotify,
      ...extra,
    });
    if (shouldNotify) this.deps.onDuplicateBlocked();
  }

  // ─── Cookies ──────────────────────────────────────────

  private async resolveCookieHeader(
    url: string,
    headerContext?: RequestHeaderContext,
    incognito?: boolean,
  ): Promise<{ value: string; source: string }> {
    if (!this.deps.getSettings().forwardCookies) return { value: '', source: 'disabled' };

    const captured = headerContext?.url === url ? headerContext.cookie?.trim() : undefined;
    if (captured) return { value: captured, source: 'request-header' };

    if (!isCookieCollectableUrl(url)) return { value: '', source: 'none' };
    try {
      const cookies = await this.deps.cookies.getAll({
        url,
        storeId: headerContext?.cookieStoreId,
        tabId: headerContext?.tabId,
        frameId: headerContext?.frameId,
        incognito,
      });
      const value = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      return { value, source: value ? 'cookies-api' : 'none' };
    } catch (e) {
      // Graceful degradation — never block the download on cookie failure.
      this.log(
        'cookie_collect_failed',
        'Cookies could not be collected',
        { url, error: errorMessage(e) },
        'warn',
      );
      return { value: '', source: 'none' };
    }
  }

  // ─── Misc Helpers ─────────────────────────────────────

  /** Release the browser item once the desktop answered for it. */
  private async cancelBrowserDownload(id: number): Promise<boolean> {
    try {
      await this.deps.downloads.cancel(id);
    } catch (e) {
      this.log(
        'download_cancel_failed',
        'Browser download could not be cancelled',
        { downloadId: id, error: errorMessage(e) },
        'warn',
      );
      return false;
    }
    await this.deps.downloads.erase({ id }).catch(() => {
      /* already removed from history — benign */
    });
    return true;
  }

  private logBrowserFallback(
    item: DownloadCandidate,
    reason: string,
    mode: 'continued',
    error?: string,
  ): void {
    this.log(
      'download_restored_to_browser',
      'Browser retained the download',
      {
        url: item.finalUrl || item.url,
        reason,
        mode,
        ...(error ? { error } : {}),
      },
      'warn',
    );
  }

  private log(
    code: DiagnosticInput['code'],
    message: string,
    context?: DiagnosticInput['context'],
    level: DiagnosticInput['level'] = 'info',
  ): void {
    this.deps.diagnosticLog.append({ level, code, message, context });
  }
}

/** Keeps what the desktop actually answered, which the user-facing message hides. */
function compatibilityError(e: ApiCompatibilityError): string {
  return e.cause ? `${e.message}: ${errorMessage(e.cause)}` : e.message;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
