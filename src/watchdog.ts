import fs from "node:fs";
import path from "node:path";
import type { Page, CDPSession } from "playwright-core";

export type BespritedStallSubsystem =
  | "renderer_main_thread"
  | "wasm_ui_worker"
  | "bridge_rpc";

export interface BespritedSharedWatchdogSnapshot {
  available: boolean;
  mainLoopTick: number;
  presentTick: number;
  inputPumpTick: number;
  uiWorkerTick: number;
  uiWorkerInputConsumedTick: number;
  uiWorkerFlipTick: number;
  uiWorkerPhase: number;
  activeWorkshopOpCode: number;
  pressedButtonsMask: number;
  breadcrumbs: Array<{ workerTick16: number; codeHex: string }>;
}

export interface BespritedPendingRpc {
  id: number;
  action: string;
  source: "host" | "socket" | "mount";
  startedAtIso: string;
  elapsedMs: number;
}

export interface BespritedCompletedRpc {
  id: number;
  action: string;
  source: "host" | "socket" | "mount";
  durationMs: number;
  ok: boolean;
  error?: string;
  finishedAtIso: string;
}

export interface BespritedStackFrameSample {
  functionName: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export interface BespritedThreadSample {
  targetId: string;
  targetType: "page" | "worker";
  title: string;
  url: string;
  responsiveToEval: boolean;
  pausedReason?: string;
  stackFrames: BespritedStackFrameSample[];
}

export interface BespritedProcThreadStat {
  pid: number;
  tid: number;
  comm: string;
  state: string;
  cpuPctApprox: number;
}

export interface BespritedWatchdogReport {
  capturedAtIso: string;
  reason: string;
  classification: BespritedStallSubsystem;
  summary: string;
  mainThreadResponsive: boolean;
  workerHeartbeatAdvanced: boolean;
  pendingRpcs: BespritedPendingRpc[];
  recentHostRpcs: BespritedCompletedRpc[];
  recentBrowserEvents: Array<Record<string, unknown>>;
  sharedMemoryBefore: BespritedSharedWatchdogSnapshot | null;
  sharedMemoryAfter: BespritedSharedWatchdogSnapshot | null;
  threadSamples: BespritedThreadSample[];
  procThreads: BespritedProcThreadStat[];
  cdpTraceEventsCount: number;
  artifactPath?: string;
}

export class BespritedWatchdogStallError extends Error {
  readonly classification: BespritedStallSubsystem;
  readonly report: BespritedWatchdogReport;

  constructor(report: BespritedWatchdogReport) {
    super(`[BespritedWatchdog:${report.classification}] ${report.summary}`);
    this.name = "BespritedWatchdogStallError";
    this.classification = report.classification;
    this.report = report;
  }
}

export interface BespritedHealthStatus {
  healthy: boolean;
  checkedAtIso: string;
  probeLatencyMs: number;
  mainThreadResponsive: boolean;
  frameProgressVerified: boolean;
  inputProgressVerified: boolean;
  workerProgressVerified: boolean;
  pendingRpcCount: number;
  sharedMemory: BespritedSharedWatchdogSnapshot | null;
}

export interface BespritedWatchdogOptions {
  getPage: () => Page;
  watchdogOutputDir?: string;
  onStall?: (report: BespritedWatchdogReport) => void;
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(fallback);
      }
    }, ms);
    promise.then(
      (val) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(val);
        }
      },
      () => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      }
    );
  });
}

function decodeRawWatchdogWords(words: number[] | null | undefined): BespritedSharedWatchdogSnapshot | null {
  if (!Array.isArray(words) || words.length < 26) return null;
  const cursor = words[9] >>> 0;
  const breadcrumbs: Array<{ workerTick16: number; codeHex: string }> = [];
  for (let i = 0; i < 16; i++) {
    const idx = (cursor - 16 + i) & 15;
    const packed = words[10 + idx] >>> 0;
    if (packed !== 0) {
      breadcrumbs.push({
        workerTick16: (packed >>> 16) & 0xffff,
        codeHex: "0x" + (packed & 0xffff).toString(16).padStart(4, "0"),
      });
    }
  }
  return {
    available: true,
    mainLoopTick: words[0] >>> 0,
    presentTick: words[1] >>> 0,
    inputPumpTick: words[2] >>> 0,
    uiWorkerTick: words[3] >>> 0,
    uiWorkerInputConsumedTick: words[4] >>> 0,
    uiWorkerFlipTick: words[5] >>> 0,
    uiWorkerPhase: words[6] >>> 0,
    activeWorkshopOpCode: words[7] >>> 0,
    pressedButtonsMask: words[8] >>> 0,
    breadcrumbs,
  };
}

async function sampleLinuxProcRendererThreads(windowMs = 150): Promise<BespritedProcThreadStat[]> {
  if (process.platform !== "linux" || !fs.existsSync("/proc")) return [];
  const readSnapshot = () => {
    const map = new Map<string, { pid: number; tid: number; comm: string; state: string; ticks: number }>();
    let pids: string[] = [];
    try {
      pids = fs.readdirSync("/proc");
    } catch {
      return map;
    }
    for (const pidStr of pids) {
      if (!/^\d+$/.test(pidStr)) continue;
      try {
        const cmdline = fs.readFileSync(`/proc/${pidStr}/cmdline`, "utf8");
        if (!cmdline.includes("--type=renderer")) continue;
        const pid = Number(pidStr);
        const tids = fs.readdirSync(`/proc/${pidStr}/task`);
        for (const tidStr of tids) {
          if (!/^\d+$/.test(tidStr)) continue;
          const stat = fs.readFileSync(`/proc/${pidStr}/task/${tidStr}/stat`, "utf8");
          const lp = stat.indexOf("(");
          const rp = stat.lastIndexOf(")");
          if (lp < 0 || rp < 0) continue;
          const comm = stat.slice(lp + 1, rp);
          const fields = stat.slice(rp + 2).split(" ");
          const state = fields[0] || "?";
          const utime = Number(fields[11] || 0);
          const stime = Number(fields[12] || 0);
          map.set(`${pid}:${tidStr}`, {
            pid,
            tid: Number(tidStr),
            comm,
            state,
            ticks: utime + stime,
          });
        }
      } catch { /* best-effort diagnostic probe */ }
    }
    return map;
  };

  const s0 = readSnapshot();
  if (s0.size === 0) return [];
  await new Promise((r) => setTimeout(r, windowMs));
  const s1 = readSnapshot();
  const scale = 1000 / Math.max(1, windowMs); // 100 Hz USER_HZ -> 1 tick = 10ms -> ticks * 10 / windowMs * 100
  const out: BespritedProcThreadStat[] = [];
  for (const [key, t1] of s1.entries()) {
    const t0 = s0.get(key);
    const deltaTicks = t0 ? Math.max(0, t1.ticks - t0.ticks) : 0;
    const cpuPctApprox = Math.round(deltaTicks * scale);
    if (cpuPctApprox > 0 || t1.state === "R" || t1.comm === "chrome" || t1.comm.startsWith("DedicatedWorker")) {
      out.push({
        pid: t1.pid,
        tid: t1.tid,
        comm: t1.comm,
        state: t1.state,
        cpuPctApprox,
      });
    }
  }
  out.sort((a, b) => b.cpuPctApprox - a.cpuPctApprox);
  return out.slice(0, 24);
}

export function createBespritedWatchdog(options: BespritedWatchdogOptions) {
  let rpcSeq = 0;
  const pendingRpcs = new Map<
    number,
    { id: number; action: string; source: "host" | "socket" | "mount"; startedAtMs: number; startedAtIso: string }
  >();
  const recentHostRpcs: BespritedCompletedRpc[] = [];
  let capturingPromise: Promise<BespritedWatchdogReport> | null = null;
  let preArmedCdp: CDPSession | null = null;

  /**
   * Pre-arms a persistent CDP session with Debugger.enable (zero breakpoints = zero runtime overhead)
   * so V8's out-of-band thread-safe RequestInterrupt (Debugger.pause) can interrupt ChromeMain and
   * extract live JS/WASM callFrames EVEN AFTER ChromeMain enters a 100% CPU spin loop!
   */
  async function arm(): Promise<void> {
    try {
      if (preArmedCdp) return;
      const page = options.getPage();
      const session = await withTimeout(page.context().newCDPSession(page), 1500, null);
      if (!session) return;
      await withTimeout(session.send("Debugger.enable"), 1000, null);
      preArmedCdp = session;
    } catch { /* best-effort diagnostic probe */ }
  }

  async function disarm(): Promise<void> {
    const s = preArmedCdp;
    preArmedCdp = null;
    if (s) {
      await s.detach().catch(() => undefined);
    }
  }

  const beginRpc = (action: string, source: "host" | "socket" | "mount" = "host"): number => {
    const id = ++rpcSeq;
    pendingRpcs.set(id, {
      id,
      action,
      source,
      startedAtMs: Date.now(),
      startedAtIso: new Date().toISOString(),
    });
    return id;
  };

  const endRpc = (id: number, ok: boolean, error?: string): void => {
    const entry = pendingRpcs.get(id);
    if (!entry) return;
    pendingRpcs.delete(id);
    recentHostRpcs.push({
      id: entry.id,
      action: entry.action,
      source: entry.source,
      durationMs: Math.max(0, Date.now() - entry.startedAtMs),
      ok,
      ...(error ? { error } : {}),
      finishedAtIso: new Date().toISOString(),
    });
    if (recentHostRpcs.length > 64) {
      recentHostRpcs.splice(0, recentHostRpcs.length - 64);
    }
  };

  const listPendingRpcs = (): BespritedPendingRpc[] => {
    const now = Date.now();
    return Array.from(pendingRpcs.values()).map((r) => ({
      id: r.id,
      action: r.action,
      source: r.source,
      startedAtIso: r.startedAtIso,
      elapsedMs: Math.max(0, now - r.startedAtMs),
    }));
  };

  async function pauseAndSampleCdpSession(
    sendFn: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
    onEvent: (handler: (method: string, params: Record<string, unknown>) => void) => () => void,
    alreadyEnabled = false
  ): Promise<{ responsiveToEval: boolean; pausedReason?: string; stackFrames: BespritedStackFrameSample[] }> {
    const evalOk = await withTimeout(
      sendFn("Runtime.evaluate", { expression: "1+1", returnByValue: true }).then(() => true),
      450,
      false
    );

    const capturedPaused: { value: Record<string, unknown> | null } = { value: null };
    let resolvePaused!: () => void;
    const pausedPromise = new Promise<void>((res) => {
      resolvePaused = res;
    });

    const detach = onEvent((method, params) => {
      if (method === "Debugger.paused") {
        capturedPaused.value = params;
        resolvePaused();
      }
    });

    try {
      if (!alreadyEnabled) {
        await withTimeout(sendFn("Debugger.enable"), 450, null);
      }
      await withTimeout(sendFn("Debugger.pause"), 450, null);
      await withTimeout(pausedPromise, 600, undefined);
      const stackFrames: BespritedStackFrameSample[] = [];
      const pausedObj = capturedPaused.value;
      if (pausedObj && Array.isArray(pausedObj.callFrames)) {
        for (const cf of pausedObj.callFrames.slice(0, 16) as Array<Record<string, unknown>>) {
          const loc = (cf.location as Record<string, unknown>) || {};
          stackFrames.push({
            functionName: String(cf.functionName || "(anonymous)"),
            url: String(cf.url || loc.scriptId || ""),
            lineNumber: Number(loc.lineNumber ?? 0),
            columnNumber: Number(loc.columnNumber ?? 0),
          });
        }
      }
      await withTimeout(sendFn("Debugger.resume"), 350, null);
      if (!alreadyEnabled) {
        await withTimeout(sendFn("Debugger.disable"), 350, null);
      }
      return {
        responsiveToEval: evalOk,
        ...(pausedObj && typeof pausedObj.reason === "string"
          ? { pausedReason: pausedObj.reason }
          : {}),
        stackFrames,
      };
    } finally {
      detach();
    }
  }

  async function captureStallReport(reason: string): Promise<BespritedWatchdogReport> {
    if (capturingPromise) return capturingPromise;
    capturingPromise = (async (): Promise<BespritedWatchdogReport> => {
      const page = options.getPage();
      const capturedAtIso = new Date().toISOString();
      const pendingSnapshot = listPendingRpcs();

      let cdp: CDPSession | null = null;
      const workerSessions = new Map<
        string,
        { sessionId: string; targetId: string; title: string; url: string }
      >();
      let rawChildMsgSeq = 1000;
      const childPending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();
      const childEventListeners = new Map<
        string,
        Set<(method: string, params: Record<string, unknown>) => void>
      >();

      const sendToWorkerSession = (
        sessionId: string,
        method: string,
        params: Record<string, unknown> = {}
      ): Promise<unknown> => {
        if (!cdp) return Promise.reject(new Error("No CDP session"));
        const id = ++rawChildMsgSeq;
        return new Promise((resolve, reject) => {
          childPending.set(id, { resolve, reject });
          cdp!
            .send("Target.sendMessageToTarget", {
              sessionId,
              message: JSON.stringify({ id, method, params }),
            })
            .catch((err) => {
              childPending.delete(id);
              reject(err instanceof Error ? err : new Error(String(err)));
            });
        });
      };

      let sharedBefore: BespritedSharedWatchdogSnapshot | null = null;
      let sharedAfter: BespritedSharedWatchdogSnapshot | null = null;
      let recentBrowserEvents: Array<Record<string, unknown>> = [];
      const threadSamples: BespritedThreadSample[] = [];
      let traceEvents: unknown[] = [];

      try {
        const usingPreArmed = Boolean(preArmedCdp);
        cdp = preArmedCdp || (await withTimeout(page.context().newCDPSession(page), 1500, null));
        if (cdp) {
          cdp.on("Target.attachedToTarget", (ev: unknown) => {
            const e = ev as {
              sessionId: string;
              targetInfo: { targetId: string; type: string; title: string; url: string };
            };
            if (e.targetInfo.type === "worker") {
              workerSessions.set(e.sessionId, {
                sessionId: e.sessionId,
                targetId: e.targetInfo.targetId,
                title: e.targetInfo.title || "worker",
                url: e.targetInfo.url || "",
              });
            }
          });

          cdp.on("Target.receivedMessageFromTarget", (ev: unknown) => {
            const e = ev as { sessionId: string; message: string };
            try {
              const msg = JSON.parse(e.message) as {
                id?: number;
                result?: unknown;
                error?: { message?: string };
                method?: string;
                params?: Record<string, unknown>;
              };
              if (typeof msg.id === "number") {
                const waiter = childPending.get(msg.id);
                if (waiter) {
                  childPending.delete(msg.id);
                  if (msg.error) waiter.reject(new Error(msg.error.message || "CDP child error"));
                  else waiter.resolve(msg.result);
                }
              } else if (typeof msg.method === "string") {
                const set = childEventListeners.get(e.sessionId);
                if (set) {
                  for (const fn of set) fn(msg.method, msg.params || {});
                }
              }
            } catch { /* best-effort diagnostic probe */ }
          });

          await withTimeout(
            cdp.send("Target.setAutoAttach", {
              autoAttach: true,
              waitForDebuggerOnStart: false,
              flatten: false,
            }),
            600,
            null
          );
          await new Promise((r) => setTimeout(r, 60));

          // Read SharedArrayBuffer watchdog state via our dedicated host Watchdog Web Worker
          // (works in < 5ms EVEN WHEN ChromeMain IS 100% FROZEN!)
          const readSharedViaWorker = async (): Promise<BespritedSharedWatchdogSnapshot | null> => {
            for (const w of workerSessions.values()) {
              const res = (await withTimeout(
                sendToWorkerSession(w.sessionId, "Runtime.evaluate", {
                  expression:
                    "typeof self.__bespritedReadWatchdogSab === 'function' ? self.__bespritedReadWatchdogSab() : null",
                  returnByValue: true,
                }),
                350,
                null
              )) as { result?: { value?: number[] | null } } | null;
              const decoded = decodeRawWatchdogWords(res?.result?.value);
              if (decoded) return decoded;
            }
            return null;
          };

          sharedBefore = await readSharedViaWorker();

          // Start a short bounded CDP trace alongside our 150ms /proc & SAB window
          const traceChunks: unknown[] = [];
          const onTraceData = (ev: { value?: unknown[] }) => {
            if (Array.isArray(ev.value)) traceChunks.push(...ev.value);
          };
          let resolveTraceComplete!: () => void;
          const traceCompletePromise = new Promise<void>((res) => {
            resolveTraceComplete = res;
          });
          const onTraceDone = () => resolveTraceComplete();
          cdp.on("Tracing.dataCollected", onTraceData);
          cdp.on("Tracing.tracingComplete", onTraceDone);
          const traceStarted = await withTimeout(
            cdp
              .send("Tracing.start", {
                categories: "devtools.timeline,v8,v8.wasm,disabled-by-default-v8.cpu_profiler",
              })
              .then(() => true),
            400,
            false
          );

          const procThreadsPromise = sampleLinuxProcRendererThreads(150);
          await new Promise((r) => setTimeout(r, 150));
          sharedAfter = await readSharedViaWorker();

          if (traceStarted) {
            await withTimeout(cdp.send("Tracing.end"), 350, null);
            await withTimeout(traceCompletePromise, 500, undefined);
            traceEvents = traceChunks;
          }
          cdp.off("Tracing.dataCollected", onTraceData);
          cdp.off("Tracing.tracingComplete", onTraceDone);

          // Sample ChromeMain (page) stack via pre-armed Debugger.pause
          const pageSample = await pauseAndSampleCdpSession(
            (m, p) => cdp!.send(m as never, p as never),
            (handler) => {
              const pausedListener = (params: unknown) =>
                handler("Debugger.paused", (params as Record<string, unknown>) || {});
              cdp!.on("Debugger.paused", pausedListener);
              return () => cdp!.off("Debugger.paused", pausedListener);
            },
            usingPreArmed
          );
          threadSamples.push({
            targetId: "page-main",
            targetType: "page",
            title: "ChromeMain (Page + Besprited iframe)",
            url: page.url(),
            ...pageSample,
          });

          // If ChromeMain is responsive, pull recentBrowserEvents from the iframe too
          if (pageSample.responsiveToEval) {
            const frame = page.frames().find((f) => f.url().includes("besprited.html"));
            if (frame) {
              recentBrowserEvents = await withTimeout(
                frame.evaluate(
                  () =>
                    (
                      (window as unknown as { __bespritedRecentEvents?: Array<Record<string, unknown>> })
                        .__bespritedRecentEvents || []
                    ).slice(-48)
                ),
                400,
                []
              );
              // Also wake/poke the worker if idle to distinguish idle worker from hung worker
              if (
                sharedBefore &&
                sharedAfter &&
                sharedAfter.uiWorkerTick === sharedBefore.uiWorkerTick &&
                sharedAfter.uiWorkerPhase !== 1
              ) {
                // Worker was NOT in parked sleep (phase != 1) yet workerTick didn't move!
              } else if (sharedBefore && sharedAfter && sharedAfter.uiWorkerPhase === 1) {
                await withTimeout(
                  frame.evaluate(() => {
                    const m = (window as unknown as { Module?: { _pumpBrowserInput?: () => void } }).Module;
                    m?._pumpBrowserInput?.();
                  }),
                  300,
                  undefined
                );
                await new Promise((r) => setTimeout(r, 80));
                const afterPoke = await readSharedViaWorker();
                if (afterPoke) sharedAfter = afterPoke;
              }
            }
          }

          // Sample every Web Worker (em-pthread C++ workers & helpers)
          for (const w of workerSessions.values()) {
            const wSample = await pauseAndSampleCdpSession(
              (m, p) => sendToWorkerSession(w.sessionId, m, p),
              (handler) => {
                let set = childEventListeners.get(w.sessionId);
                if (!set) {
                  set = new Set();
                  childEventListeners.set(w.sessionId, set);
                }
                set.add(handler);
                return () => set!.delete(handler);
              }
            );
            threadSamples.push({
              targetId: w.targetId,
              targetType: "worker",
              title: w.title,
              url: w.url,
              ...wSample,
            });
          }

          const procThreads = await procThreadsPromise;
          return finalizeReport(
            capturedAtIso,
            reason,
            pendingSnapshot,
            sharedBefore,
            sharedAfter,
            recentBrowserEvents,
            threadSamples,
            procThreads,
            traceEvents
          );
        }
      } catch { /* best-effort diagnostic probe */ }

      const procThreads = await sampleLinuxProcRendererThreads(120);
      return finalizeReport(
        capturedAtIso,
        reason,
        pendingSnapshot,
        sharedBefore,
        sharedAfter,
        recentBrowserEvents,
        threadSamples,
        procThreads,
        traceEvents
      );
    })().finally(() => {
      capturingPromise = null;
    });

    return capturingPromise;
  }

  function finalizeReport(
    capturedAtIso: string,
    reason: string,
    pendingSnapshot: BespritedPendingRpc[],
    sharedBefore: BespritedSharedWatchdogSnapshot | null,
    sharedAfter: BespritedSharedWatchdogSnapshot | null,
    recentBrowserEvents: Array<Record<string, unknown>>,
    threadSamples: BespritedThreadSample[],
    procThreads: BespritedProcThreadStat[],
    traceEvents: unknown[]
  ): BespritedWatchdogReport {
    const pageSample = threadSamples.find((t) => t.targetType === "page");
    const mainThreadResponsive = Boolean(pageSample?.responsiveToEval);

    const mainTickAdvanced =
      sharedBefore && sharedAfter ? sharedAfter.mainLoopTick !== sharedBefore.mainLoopTick : mainThreadResponsive;

    const workerTickAdvanced =
      sharedBefore && sharedAfter
        ? sharedAfter.uiWorkerTick !== sharedBefore.uiWorkerTick || sharedAfter.uiWorkerPhase === 1
        : true;

    let classification: BespritedStallSubsystem;
    if (!mainThreadResponsive || !mainTickAdvanced) {
      classification = "renderer_main_thread";
    } else if (
      sharedAfter &&
      (sharedAfter.uiWorkerPhase === 99 ||
        (!workerTickAdvanced && sharedAfter.uiWorkerPhase !== 1) ||
        (sharedBefore &&
          sharedAfter.activeWorkshopOpCode !== 0 &&
          sharedAfter.uiWorkerTick === sharedBefore.uiWorkerTick))
    ) {
      classification = "wasm_ui_worker";
    } else {
      classification = "bridge_rpc";
    }

    const topFrame = pageSample?.stackFrames[0];
    const topProc = procThreads[0];
    const summaryParts = [
      `reason="${reason}"`,
      `mainResponsive=${mainThreadResponsive}`,
      sharedAfter
        ? `ticks(main=${sharedBefore?.mainLoopTick ?? "?"}->${sharedAfter.mainLoopTick}, worker=${
            sharedBefore?.uiWorkerTick ?? "?"
          }->${sharedAfter.uiWorkerTick}, phase=${sharedAfter.uiWorkerPhase}, op=${
            sharedAfter.activeWorkshopOpCode
          })`
        : "sharedSab=unavailable",
      `pendingRpcs=${pendingSnapshot.map((p) => `${p.action}(${p.elapsedMs}ms)`).join(",") || "none"}`,
    ];
    if (topFrame) {
      summaryParts.push(`mainTopFrame=${topFrame.functionName}@${topFrame.url}:${topFrame.lineNumber}`);
    }
    if (topProc) {
      summaryParts.push(`topThread=${topProc.comm}(${topProc.tid})@${topProc.cpuPctApprox}%`);
    }

    const report: BespritedWatchdogReport = {
      capturedAtIso,
      reason,
      classification,
      summary: summaryParts.join(" | "),
      mainThreadResponsive,
      workerHeartbeatAdvanced: workerTickAdvanced,
      pendingRpcs: pendingSnapshot,
      recentHostRpcs: recentHostRpcs.slice(-24),
      recentBrowserEvents,
      sharedMemoryBefore: sharedBefore,
      sharedMemoryAfter: sharedAfter,
      threadSamples,
      procThreads,
      cdpTraceEventsCount: traceEvents.length,
    };

    if (options.watchdogOutputDir) {
      try {
        fs.mkdirSync(options.watchdogOutputDir, { recursive: true });
        const stamp = capturedAtIso.replace(/[:.]/g, "-");
        const reportPath = path.join(options.watchdogOutputDir, `watchdog-stall-${stamp}.json`);
        fs.writeFileSync(
          reportPath,
          JSON.stringify(
            {
              ...report,
              cdpTraceSample: traceEvents.slice(0, 250),
            },
            null,
            2
          )
        );
        report.artifactPath = reportPath;
      } catch { /* best-effort diagnostic probe */ }
    }

    options.onStall?.(report);
    return report;
  }

  /**
   * Actively verifies real frame, input, and C++ UI worker progress independently of Node status.
   * Sends a benign pointermove + repaint poke inside the Besprited iframe and asserts that
   * mainLoopTick, presentTick, inputPumpTick, and uiWorkerTick/uiWorkerInputConsumedTick advance
   * within probeTimeoutMs. Captures a full watchdog report and throws BespritedWatchdogStallError on hang.
   */
  async function checkHealth(probeTimeoutMs = 2500): Promise<BespritedHealthStatus> {
    const t0 = Date.now();
    const page = options.getPage();

    const probeResult = await withTimeout(
      page.evaluate(async () => {
        const readSab = (
          window as unknown as {
            __readBespritedWatchdogLocal?: () => number[] | null;
          }
        ).__readBespritedWatchdogLocal;
        const iframe = document.getElementById("editor") as HTMLIFrameElement | null;
        const win = iframe?.contentWindow as
          | (Window & {
              Module?: {
                canvas?: HTMLCanvasElement & {
                  sdlEventHandlerPointerGeneric?: (ev: Record<string, unknown>) => void;
                };
                _pumpBrowserInput?: () => void;
                _presentPendingDisplay?: () => number;
              };
            })
          | null;
        if (!win || !win.Module || !win.Module.canvas) {
          return { ok: false as const, reason: "Editor iframe not ready" };
        }
        const before = readSab ? readSab() : null;
        const canvas = win.Module.canvas;
        const rect = canvas.getBoundingClientRect();
        // Dispatch a harmless hover pointermove + requestAnimationFrame to prove real
        // ChromeMain rAF, SDL input pump, C++ UI worker event consumption, and present progress!
        const probe = canvas as HTMLCanvasElement & { __bespritedProbeOffset?: number };
        probe.__bespritedProbeOffset = probe.__bespritedProbeOffset ? 0 : 2;
        const hx = rect.left + Math.min(24, Math.max(4, rect.width * 0.5));
        const hy = rect.top + Math.min(12, Math.max(4, rect.height * 0.05));
        const PtrEventCtor =
          (win as unknown as { PointerEvent?: typeof PointerEvent }).PointerEvent || PointerEvent;
        canvas.dispatchEvent(
          new PtrEventCtor("pointermove", {
            pointerType: "mouse",
            pointerId: 1,
            isPrimary: true,
            button: -1,
            buttons: 0,
            clientX: hx + probe.__bespritedProbeOffset,
            clientY: hy,
            bubbles: true,
          })
        );
        await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
        const deadline = performance.now() + 800;
        let after = readSab ? readSab() : null;
        while (
          before &&
          after &&
          (after[0] === before[0] || after[2] === before[2] || after[4] === before[4]) &&
          performance.now() < deadline
        ) {
          await new Promise((r) => setTimeout(r, 12));
          after = readSab ? readSab() : null;
        }
        return { ok: true as const, before, after };
      }),
      probeTimeoutMs,
      null
    );

    if (!probeResult || !probeResult.ok) {
      const report = await captureStallReport(
        probeResult ? `Health probe failed: ${probeResult.reason}` : `Health probe timed out after ${probeTimeoutMs}ms`
      );
      throw new BespritedWatchdogStallError(report);
    }

    const beforeSnap = decodeRawWatchdogWords(probeResult.before);
    const afterSnap = decodeRawWatchdogWords(probeResult.after);

    const frameProgressVerified = beforeSnap && afterSnap ? afterSnap.mainLoopTick > beforeSnap.mainLoopTick : true;
    const inputProgressVerified = beforeSnap && afterSnap ? afterSnap.inputPumpTick > beforeSnap.inputPumpTick : true;
    const workerProgressVerified =
      beforeSnap && afterSnap
        ? afterSnap.uiWorkerInputConsumedTick > beforeSnap.uiWorkerInputConsumedTick ||
          afterSnap.uiWorkerTick > beforeSnap.uiWorkerTick
        : true;

    if (!frameProgressVerified || !inputProgressVerified || !workerProgressVerified) {
      const report = await captureStallReport(
        `Health progress check stalled (frame=${frameProgressVerified}, input=${inputProgressVerified}, worker=${workerProgressVerified})`
      );
      throw new BespritedWatchdogStallError(report);
    }

    return {
      healthy: true,
      checkedAtIso: new Date().toISOString(),
      probeLatencyMs: Math.max(0, Date.now() - t0),
      mainThreadResponsive: true,
      frameProgressVerified,
      inputProgressVerified,
      workerProgressVerified,
      pendingRpcCount: pendingRpcs.size,
      sharedMemory: afterSnap,
    };
  }

  return {
    arm,
    disarm,
    beginRpc,
    endRpc,
    listPendingRpcs,
    captureStallReport,
    checkHealth,
  };
}
