/**
 * Sandbox Mode: an isolated, headed Chromium via Playwright with its own
 * persistent profile (logins/cookies survive between sessions) and any
 * unpacked extensions the user listed. Implements the SAME BrowserDriver
 * interface as Attach Mode, so the executor/LLM layer is unchanged.
 *
 * playwright-core is bundled separately (dist/sandbox.js) and lazy-required so
 * the main extension stays light and missing playwright is a friendly error.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigSnapshot } from '../config';
import { DriverEvent, DriverMode, InteractiveElement, PanelInputEvent, TargetInfo, ToolExecutionResult, BrowserDriver } from './types';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const playwright = (): typeof import('playwright-core') => require('playwright-core');

type PWPage = import('playwright-core').Page;
type PWContext = import('playwright-core').BrowserContext;

export interface SandboxOptions {
  userDataDir: string;
  getConfig: () => ConfigSnapshot;
  extractScriptPath: string;
  /** Localhost debugging port; also used to ADOPT an already-running sandbox. */
  cdpPort?: number;
  /** File where the owned launch records its debug port (cleaned on stop). */
  portFile?: string;
  /** When provided and false-y, frame capture is skipped (e.g. panel hidden). */
  shouldStream?: () => boolean;
}

export class SandboxDriver implements BrowserDriver {
  readonly mode: DriverMode = 'sandbox';
  private ctx: PWContext | null = null;
  private current: PWPage | null = null;
  private pageIds = new WeakMap<PWPage, string>();
  private idCounter = 0;
  private eventHandlers = new Set<(e: DriverEvent) => void>();
  private elementCache = new Map<number, InteractiveElement>();
  private consoleBuffer: Array<{ text: string; level?: string; ts: number }> = [];
  private networkBuffer: Array<{ url: string; method: string; status: number | null; ts: number }> = [];
  private frameTimer: NodeJS.Timeout | null = null;
  private frameBusy = false;
  private extractSrc: string | null = null;
  private starting: Promise<void> | null = null;
  /** Set when we attached to an already-running browser — stop() then only disconnects. */
  private viaCdp: import('playwright-core').Browser | null = null;

  constructor(private opts: SandboxOptions) {}

  // ------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    if (this.ctx) {
      return;
    }
    if (this.starting) {
      return this.starting;
    }
    this.starting = (async () => {
      let pw: typeof import('playwright-core');
      try {
        pw = playwright();
      } catch (e) {
        throw new Error(
          `The Playwright runtime shipped with the extension is missing or failed to load (${e instanceof Error ? e.message : String(e)}). Reinstall the extension — it bundles node_modules/playwright-core.`
        );
      }
      if (!pw?.chromium?.launchPersistentContext) {
        throw new Error('The Playwright runtime loaded but exposes no chromium API. Reinstall the extension so node_modules/playwright-core is intact.');
      }
      const cfg = this.opts.getConfig();
      fs.mkdirSync(this.opts.userDataDir, { recursive: true });
      const args: string[] = [];
      const exts = cfg.sandboxExtensionPaths.filter((p) => p && fs.existsSync(p));
      if (exts.length > 0) {
        args.push(`--disable-extensions-except=${exts.join(',')}`, `--load-extension=${exts.join(',')}`);
      }
      args.push(...cfg.sandboxExtraArgs);
      const cdpPort = this.opts.cdpPort;

      // A second process (e.g. the MCP server for an AI chat) must not fight
      // over the profile: adopt the already-running sandbox via its local
      // debugging port instead of launching a second instance.
      if (cdpPort && (await SandboxDriver.cdpAlive(cdpPort))) {
        const browser = await pw.chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`, { timeout: 5000 });
        this.viaCdp = browser;
        const ctx = browser.contexts()[0] ?? (await browser.newContext());
        this.adoptContext(ctx);
        this.startFrames();
        this.emit({ kind: 'console', payload: { text: `sandbox: attached to the running browser on 127.0.0.1:${cdpPort}`, level: 'info' } });
        return;
      }
      if (cdpPort) {
        args.push(`--remote-debugging-port=${cdpPort}`);
      }

      const launch = (channel: string | undefined) =>
        pw.chromium.launchPersistentContext(this.opts.userDataDir, {
          headless: false,
          // 'chromium' is not a launchable channel for playwright-core (it
          // ships no browser binaries) — undefined selects the bundled build.
          channel: channel === 'chromium' ? undefined : channel,
          executablePath: cfg.sandboxExecutablePath || undefined,
          args,
          viewport: null,
          acceptDownloads: true,
        });

      const configuredChannel = cfg.sandboxExecutablePath ? undefined : cfg.sandboxChromeChannel;
      // Default 'chrome' falls back to Edge, then the bundled build, so the
      // sandbox still opens on machines without Google Chrome installed.
      const attempts: Array<string | undefined> =
        !cfg.sandboxExecutablePath && configuredChannel === 'chrome' ? ['chrome', 'msedge', undefined] : [configuredChannel];
      let ctx: PWContext | null = null;
      let usedChannel: string | undefined;
      let lastErr: unknown;
      for (const channel of attempts) {
        try {
          ctx = await launch(channel);
          usedChannel = channel;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!ctx) {
        const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
        throw new Error(
          `Failed to launch the sandbox browser (channel: ${cfg.sandboxExecutablePath ? 'custom executablePath' : cfg.sandboxChromeChannel}). ` +
            'playwright-core ships no browser binaries. Install Google Chrome or Microsoft Edge and select the matching channel, ' +
            'point "aiBrowserControl.sandbox.executablePath" at an explicit browser executable, ' +
            'or run "npx playwright install chromium" to fetch the bundled Chromium. ' +
            `Original error: ${msg}`
        );
      }
      if (usedChannel !== configuredChannel) {
        this.emit({
          kind: 'console',
          payload: { text: `sandbox: launched via '${usedChannel ?? 'bundled chromium'}' (configured channel '${configuredChannel ?? 'default'}' unavailable).`, level: 'info' },
        });
      }
      this.adoptContext(ctx);
      if (this.opts.portFile && cdpPort) {
        try {
          fs.writeFileSync(this.opts.portFile, String(cdpPort));
        } catch {
          /* best effort */
        }
      }
      this.startFrames();
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** Wire pages/events for a context we either launched or attached to. */
  private adoptContext(ctx: PWContext): void {
    this.ctx = ctx;
    for (const page of ctx.pages()) {
      this.trackPage(page);
    }
    this.current = ctx.pages()[ctx.pages().length - 1] ?? null;
    ctx.on('page', (page) => {
      this.trackPage(page);
      if (!this.current) {
        this.current = page;
      }
    });
    ctx.on('close', () => {
      this.ctx = null;
      this.current = null;
      this.stopFrames();
      this.emit({ kind: 'closed', payload: { reason: 'window closed' } });
    });
  }

  /** True when a Chromium is already listening on the shared debug port. */
  private static async cdpAlive(port: number): Promise<boolean> {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(800) });
      return res.ok;
    } catch {
      return false;
    }
  }

  private trackPage(page: PWPage): void {
    this.pageIds.set(page, `page-${++this.idCounter}`);
    page.on('console', (msg) => {
      this.consoleBuffer.push({ text: `[${msg.type()}] ${msg.text()}`.slice(0, 500), level: msg.type(), ts: Date.now() });
      if (this.consoleBuffer.length > 200) {
        this.consoleBuffer.shift();
      }
      this.emit({ kind: 'console', payload: { text: msg.text().slice(0, 300), level: msg.type() } });
    });
    page.on('pageerror', (err) => {
      this.consoleBuffer.push({ text: `[pageerror] ${err.message}`.slice(0, 500), level: 'error', ts: Date.now() });
    });
    page.on('response', (resp) => {
      this.networkBuffer.push({ url: resp.url(), method: resp.request().method(), status: resp.status(), ts: Date.now() });
      if (this.networkBuffer.length > 500) {
        this.networkBuffer.shift();
      }
    });
    page.on('close', () => {
      if (this.current === page) {
        this.current = this.ctx?.pages().slice(-1)[0] ?? null;
      }
    });
  }

  async stop(): Promise<void> {
    this.stopFrames();
    this.elementCache.clear();
    const cdp = this.viaCdp;
    const ctx = this.ctx;
    this.viaCdp = null;
    this.ctx = null;
    this.current = null;
    if (cdp) {
      // Attached to a browser someone else (usually the VS Code panel) owns:
      // disconnect only — the window must stay open.
      await cdp.close().catch(() => undefined);
      return;
    }
    if (this.opts.portFile) {
      try {
        fs.rmSync(this.opts.portFile, { force: true });
      } catch {
        /* ignore */
      }
    }
    if (ctx) {
      await ctx.close().catch(() => undefined);
    }
  }

  isActive(): boolean {
    return this.ctx !== null;
  }

  /** Bring the sandbox window/page to the front. */
  async focus(): Promise<void> {
    const page = this.requirePage();
    await page.bringToFront().catch(() => undefined);
  }

  onEvent(cb: (e: DriverEvent) => void): { dispose(): void } {
    this.eventHandlers.add(cb);
    return { dispose: () => this.eventHandlers.delete(cb) };
  }

  private emit(e: DriverEvent): void {
    for (const cb of this.eventHandlers) {
      cb(e);
    }
  }

  // ------------------------------------------------------------- helpers

  private page(): PWPage {
    if (!this.ctx || !this.current) {
      throw new Error('Sandbox browser is not running.');
    }
    return this.current;
  }

  private requirePage(): PWPage {
    if (!this.ctx) {
      throw new Error('Sandbox browser is not running. Click Start Sandbox / create a profile first.');
    }
    if (!this.current || this.current.isClosed()) {
      this.current = this.ctx.pages().slice(-1)[0] ?? null;
      if (!this.current) {
        throw new Error('No open page in the sandbox browser.');
      }
    }
    return this.current;
  }

  private async extract(page: PWPage): Promise<InteractiveElement[]> {
    const src = await this.extractSource();
    return (await page.evaluate(`(() => { ${src}; return window.__AIC_extract({}); })()`)) as InteractiveElement[];
  }

  private async extractSource(): Promise<string> {
    if (this.extractSrc === null) {
      this.extractSrc = await fs.promises.readFile(this.opts.extractScriptPath, 'utf8');
    }
    return this.extractSrc;
  }

  /**
   * Resolve an element/selector to an anchored attribute selector (preferred)
   * or a viewport point (fallback for off-screen/stale elements).
   */
  private async locate(page: PWPage, args: Record<string, unknown>): Promise<{ selector?: string; point?: { x: number; y: number } }> {
    if (typeof args.element === 'number') {
      const src = await this.extractSource();
      return (await page.evaluate(
        `(() => { ${src};
          const els = window.__AIC_extract({ maxVisible: 500 });
          const info = els.find(e => e.index === ${args.element});
          if (!info) throw new Error('Element index ${args.element} is stale — call get_interactive_elements again.');
          const candidates = document.querySelectorAll(info.tag);
          for (const el of candidates) {
            const r = el.getBoundingClientRect();
            if (Math.round(r.x) === info.rect.x && Math.round(r.y) === info.rect.y &&
                Math.round(r.width) === info.rect.width && Math.round(r.height) === info.rect.height) {
              el.setAttribute('data-aic-target', '1');
              return { selector: '[data-aic-target="1"]' };
            }
          }
          return { point: { x: info.rect.x + Math.round(info.rect.width / 2), y: info.rect.y + Math.round(info.rect.height / 2) } };
        })()`
      )) as { selector?: string; point?: { x: number; y: number } };
    }
    if (typeof args.selector === 'string' && args.selector) {
      return { selector: args.selector };
    }
    return {};
  }

  private async clearAnchor(page: PWPage): Promise<void> {
    await page.evaluate(`(() => { document.querySelectorAll('[data-aic-target]').forEach(e => e.removeAttribute('data-aic-target')); })()`).catch(() => undefined);
  }

  // ------------------------------------------------------------- frames

  private startFrames(): void {
    this.stopFrames();
    const fps = this.opts.getConfig().streamingFps;
    if (fps <= 0) {
      return;
    }
    this.frameTimer = setInterval(() => void this.captureFrame(), Math.max(150, Math.round(1000 / fps)));
  }

  private stopFrames(): void {
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
  }

  private async captureFrame(): Promise<void> {
    if (this.frameBusy || !this.current || this.current.isClosed()) {
      return;
    }
    // Full-viewport JPEG capture costs real CPU on the browser's main thread;
    // skip entirely when nobody is watching (panel hidden).
    if (this.opts.shouldStream && !this.opts.shouldStream()) {
      return;
    }
    this.frameBusy = true;
    try {
      const quality = Math.round(this.opts.getConfig().streamingQuality);
      const jpeg = await this.current.screenshot({ type: 'jpeg', quality: Math.min(100, Math.max(10, quality)) });
      this.emit({
        kind: 'frame',
        payload: { jpeg: jpeg.toString('base64'), url: this.current.url(), title: await this.current.title().catch(() => ''), ts: Date.now() },
      });
    } catch {
      /* page busy or closed — skip this frame */
    } finally {
      this.frameBusy = false;
    }
  }

  /**
   * Raw panel input straight into the sandbox page (not an AI tool call).
   * Best-effort: never throws — failures surface as a console event so they
   * land in the panel's action log.
   */
  async inputEvent(evt: PanelInputEvent): Promise<void> {
    try {
      const page = this.requirePage();
      if (evt.kind === 'click' || evt.kind === 'dblclick') {
        let size = page.viewportSize();
        if (!size) {
          // viewport: null launch mode — ask the page for its real dimensions.
          const dim = (await page.evaluate('({w: innerWidth, h: innerHeight})')) as { w: number; h: number };
          size = { width: dim.w, height: dim.h };
        }
        const x = Math.round(evt.fx * size.width);
        const y = Math.round(evt.fy * size.height);
        await page.mouse.click(x, y, { clickCount: evt.kind === 'dblclick' ? 2 : 1 });
      } else if (evt.kind === 'wheel') {
        await page.mouse.wheel(evt.dx, evt.dy);
      } else if (evt.kind === 'key') {
        await page.keyboard.press(evt.key);
      } else if (evt.kind === 'text') {
        await page.keyboard.type(evt.text, { delay: 15 });
      }
    } catch (e) {
      this.emit({ kind: 'console', payload: { text: `input: ${e instanceof Error ? e.message : String(e)}`, level: 'warning' } });
    }
  }
  // ------------------------------------------------------------- tools

  async execute(tool: string, args: Record<string, unknown>, abortSignal: AbortSignal): Promise<ToolExecutionResult> {
    await this.start();
    if (abortSignal.aborted) {
      return { ok: false, error: 'cancelled' };
    }
    // Race the actual dispatch against the abort signal so Take Control/Stop
    // halts in-flight actions within ~a second, instead of waiting out long
    // Playwright ops (wait_for up to 60s, navigations 25s). The underlying op
    // may keep running briefly in the background — accepted by design.
    return await Promise.race([this.executeInner(tool, args, abortSignal), abortPromise(abortSignal)]);
  }

  private async executeInner(tool: string, args: Record<string, unknown>, abortSignal: AbortSignal): Promise<ToolExecutionResult> {
    const page = this.requirePage();
    const url = page.url();

    switch (tool) {
      case 'navigate': {
        await page.goto(String(args.url), { waitUntil: 'domcontentloaded', timeout: 25000 });
        return { ok: true, data: { url: page.url(), title: await page.title() }, url: page.url() };
      }
      case 'reload': {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => undefined);
        return { ok: true, data: { url: page.url(), title: await page.title() }, url: page.url() };
      }
      case 'click': {
        const loc = await this.locate(page, args);
        try {
          if (loc.point) {
            // extract() reports viewport coordinates, matching mouse.click
            await page.mouse.click(loc.point.x, loc.point.y);
          } else if (loc.selector) {
            await page.locator(loc.selector).first().click({ timeout: 8000 });
          } else {
            throw new Error('click needs an element index, selector or x/y');
          }
        } finally {
          await this.clearAnchor(page);
        }
        return { ok: true, data: { clicked: args }, url: page.url() };
      }
      case 'type_text': {
        const loc = await this.locate(page, args);
        try {
          if (!loc.selector) {
            throw new Error('type_text needs an element index or selector');
          }
          if (args.useKeystrokes === true) {
            // Real per-key events (e.g. for autocomplete widgets).
            const target = page.locator(loc.selector).first();
            if (args.clear !== false) {
              await target.fill('');
            }
            await target.focus({ timeout: 5000 });
            await page.keyboard.type(String(args.text), { delay: 20 });
            return { ok: true, data: { typed: '<keystrokes>', length: String(args.text).length }, url };
          }
          const selJson = JSON.stringify(loc.selector);
          const textJson = JSON.stringify(String(args.text));
          const append = args.clear === false;
          const ok = await page.evaluate(
            `(() => {
              const el = document.querySelector(${selJson});
              if (!el) throw new Error('No element matches ' + ${selJson});
              if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.isContentEditable)) throw new Error('Not a writable text field');
              if (el.disabled || el.readOnly) throw new Error('Element is disabled or read-only');
              const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
              const desc = Object.getOwnPropertyDescriptor(proto, 'value');
              const next = ${append ? 'String(el.value || "") + ' : ''}${textJson};
              desc && desc.set && desc.set.call(el, next);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return true;
            })()`
          );
          if (!ok) {
            throw new Error('Typing failed.');
          }
        } finally {
          await this.clearAnchor(page);
        }
        return { ok: true, data: { typed: args.clear === false ? 'appended' : 'replaced', length: String(args.text).length }, url };
      }
      case 'press_key': {
        if (args.element !== undefined || args.selector) {
          const loc = await this.locate(page, args);
          if (loc.selector) {
            await page.locator(loc.selector).first().focus({ timeout: 5000 }).catch(() => undefined);
          }
          await this.clearAnchor(page);
        }
        await page.keyboard.press(String(args.key ?? 'Enter'));
        return { ok: true, data: { pressed: args.key }, url };
      }
      case 'scroll': {
        const dir = String(args.direction ?? 'down');
        const amt = Number(args.amount ?? 600);
        await page.evaluate(`window.scrollBy({ left: ${dir === 'left' ? -amt : dir === 'right' ? amt : 0}, top: ${dir === 'up' ? -amt : dir === 'down' ? amt : 0} })`);
        return { ok: true, data: { scrollY: await page.evaluate('Math.round(window.scrollY)') }, url };
      }
      case 'screenshot': {
        const jpeg = await page.screenshot({ type: 'jpeg', quality: Math.round(this.opts.getConfig().streamingQuality) });
        return { ok: true, data: { url: page.url() }, screenshotBase64: jpeg.toString('base64'), url: page.url() };
      }
      case 'get_page_text': {
        const text = (await page.evaluate(`(document.body ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n')`)) as string;
        return { ok: true, data: { text: String(text).slice(0, 40000), url: page.url(), title: await page.title() }, url: page.url() };
      }
      case 'get_interactive_elements': {
        const elements = await this.extract(page);
        this.elementCache.clear();
        for (const el of elements) {
          this.elementCache.set(el.index, el);
        }
        return { ok: true, data: { elements, url: page.url(), title: await page.title() }, url: page.url() };
      }
      case 'find_element': {
        const src = await this.extractSource();
        const elements = (await page.evaluate(
          `(() => { ${src}; return window.__AIC_find(${JSON.stringify(String(args.description))}); })()`
        )) as InteractiveElement[];
        for (const el of elements) {
          this.elementCache.set(el.index, el);
        }
        return { ok: true, data: { elements, url: page.url() }, url: page.url() };
      }
      case 'wait_for': {
        const ms = Math.min(Number(args.ms) || 10000, 60000);
        if (args.selector) {
          await page.waitForSelector(String(args.selector), { timeout: ms, state: 'attached' });
          return { ok: true, data: { found: true }, url: page.url() };
        }
        await page.waitForTimeout(ms);
        return { ok: true, data: { waited: ms }, url: page.url() };
      }
      case 'go_back': {
        await page.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => undefined);
        return { ok: true, data: { url: page.url() }, url: page.url() };
      }
      case 'go_forward': {
        await page.goForward({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => undefined);
        return { ok: true, data: { url: page.url() }, url: page.url() };
      }
      case 'new_tab': {
        const p = await this.ctx!.newPage();
        this.trackPage(p);
        if (args.url) {
          await p.goto(String(args.url), { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => undefined);
        }
        this.current = p;
        return { ok: true, data: { tabId: this.pageIds.get(p), url: p.url() }, url: p.url() };
      }
      case 'switch_tab': {
        const target = this.ctx!.pages().find((p) => this.pageIds.get(p) === String(args.id));
        if (!target) {
          throw new Error(`No tab with id ${args.id} (see list_tabs).`);
        }
        this.current = target;
        await target.bringToFront().catch(() => undefined);
        return { ok: true, data: { tabId: args.id, url: target.url() }, url: target.url() };
      }
      case 'close_tab': {
        const target = this.ctx!.pages().find((p) => this.pageIds.get(p) === String(args.id));
        if (!target) {
          throw new Error(`No tab with id ${args.id}.`);
        }
        await target.close();
        return { ok: true, data: { closed: args.id } };
      }
      case 'list_tabs': {
        const pages = this.ctx!.pages();
        const tabs = [];
        for (const p of pages) {
          tabs.push({ id: this.pageIds.get(p) ?? '', title: await p.title().catch(() => ''), url: p.url(), active: p === this.current });
        }
        return { ok: true, data: { tabs } };
      }
      case 'download_file': {
        const resp = await page.request.get(String(args.url));
        const body = await resp.body();
        const nameFromUrl = path.basename(new URL(String(args.url)).pathname) || 'download.bin';
        const savePath = path.join(os.homedir(), 'Downloads', nameFromUrl);
        await fs.promises.writeFile(savePath, body);
        return { ok: true, data: { path: savePath, bytes: body.length } };
      }
      case 'upload_file': {
        const loc = await this.locate(page, args);
        try {
          if (!loc.selector) {
            throw new Error('upload_file needs an element index or selector pointing at a file input');
          }
          await page.locator(loc.selector).first().setInputFiles(String(args.path), { timeout: 8000 });
        } finally {
          await this.clearAnchor(page);
        }
        return { ok: true, data: { uploaded: { path: args.path } }, url };
      }
      case 'get_console_logs': {
        return { ok: true, data: { console: this.consoleBuffer.slice(-200) } };
      }
      case 'get_network_log': {
        return { ok: true, data: { network: this.networkBuffer.slice(-500) } };
      }
      case 'execute_js': {
        const value = await page.evaluate(String(args.code));
        return { ok: true, data: { value } };
      }
      case 'status': {
        return { ok: true, data: { url: page.url(), title: await page.title() }, url: page.url() };
      }
      default:
        return { ok: false, error: `Tool ${tool} is not implemented in Sandbox Mode yet.` };
    }
  }

  async inspectTarget(target: { element?: number; selector?: string }, _currentUrl: string): Promise<TargetInfo | null> {
    try {
      const page = this.requirePage();
      const src = await this.extractSource();
      if (typeof target.element === 'number') {
        return (await page.evaluate(
          `(() => { ${src};
            const els = window.__AIC_extract({ maxVisible: 500 });
            const info = els.find(e => e.index === ${target.element});
            if (!info) return null;
            return { tag: info.tag, text: info.text, inputType: info.inputType, sensitive: info.sensitive, sensitiveKind: info.sensitiveKind };
          })()`
        )) as TargetInfo | null;
      }
      if (target.selector) {
        return (await page.evaluate(
          `(() => { ${src};
            const el = document.querySelector(${JSON.stringify(target.selector)});
            if (!el) return null;
            const s = window.__AIC_isSensitive(el);
            return { tag: el.tagName.toLowerCase(), text: (el.innerText || '').slice(0, 120), sensitive: s.sensitive, sensitiveKind: s.kind };
          })()`
        )) as TargetInfo | null;
      }
      return null;
    } catch {
      return null;
    }
  }

  async currentUrl(): Promise<string> {
    try {
      return this.requirePage().url();
    } catch {
      return '';
    }
  }

  getCachedElement(index: number): InteractiveElement | undefined {
    return this.elementCache.get(index);
  }

  invalidateCache(): void {
    this.elementCache.clear();
  }
}
/** Rejects with Error('cancelled') as soon as the signal fires. */
function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) {
      reject(new Error('cancelled'));
      return;
    }
    const onAbort = () => reject(new Error('cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}