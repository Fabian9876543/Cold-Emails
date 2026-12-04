import type { AppContext } from "../context";
import { pruneEvents } from "../lib/events";
import { checkCampaignHealth, completeFinishedCampaigns } from "../campaigns/health";
import { recoverInterruptedSends, runSendTick } from "./sender";
import { runInboxPoll } from "./inboxPoller";
import { recoverInterruptedAi, runAiJobs } from "../ai/jobs";

export interface WorkerHandle {
  /** Erfüllt, sobald der erste Abruf der Posteingänge und der erste Versand-Durchlauf erledigt sind (oder der Worker gestoppt wurde). */
  ready: Promise<void>;
  stop(): Promise<void>;
}

export interface WorkerOptions {
  sendIntervalMs?: number;
  inboxIntervalMs?: number;
  aiIntervalMs?: number;
  housekeepingIntervalMs?: number;
  /** So lange wartet der Versand beim Start höchstens auf den ersten Abruf der Posteingänge. */
  initialSyncTimeoutMs?: number;
}

const DEFAULTS: Required<WorkerOptions> = {
  sendIntervalMs: 20_000,
  inboxIntervalMs: 60_000,
  aiIntervalMs: 5_000,
  housekeepingIntervalMs: 15 * 60_000,
  initialSyncTimeoutMs: 2 * 60_000,
};

interface Loop {
  stop(): Promise<void>;
}

function startLoop(
  ctx: AppContext,
  name: string,
  intervalMs: number,
  initialDelayMs: number,
  fn: () => Promise<unknown>,
  onFirstRun?: () => void,
): Loop {
  let stopped = false;
  let first = true;
  let running: Promise<void> | null = null;
  let timer: NodeJS.Timeout | null = null;
  const run = () => {
    if (stopped) return;
    running = (async () => {
      try {
        await fn();
      } catch (err) {
        ctx.log.error({ err }, `Hintergrundaufgabe „${name}“ fehlgeschlagen`);
      }
    })().finally(() => {
      running = null;
      if (first) {
        first = false;
        onFirstRun?.();
      }
      if (!stopped) timer = setTimeout(run, intervalMs);
    });
  };
  timer = setTimeout(run, initialDelayMs);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (running) await running;
      if (first) {
        // Gestoppt, bevor der erste Durchlauf lief: Wer darauf wartet, soll nicht ewig warten.
        first = false;
        onFirstRun?.();
      }
    },
  };
}

export function housekeeping(ctx: AppContext): void {
  const now = ctx.clock.now();
  ctx.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
  pruneEvents(ctx.db, now);
  ctx.db.prepare("DELETE FROM website_cache WHERE fetched_at < ?").run(now - 30 * 86_400_000);
  const active = ctx.db.prepare("SELECT id FROM campaigns WHERE status = 'active'").all() as { id: number }[];
  active.forEach((c) => checkCampaignHealth(ctx, c.id));
  completeFinishedCampaigns(ctx);
}

/** Wartet höchstens `ms` auf `promise`. Danach geht es weiter, während `promise` im Hintergrund weiterläuft. */
async function waitAtMost(promise: Promise<void>, ms: number, onTimeout: () => void): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      onTimeout();
      resolve();
    }, ms);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Startet die Hintergrundprozesse. Zuerst werden alle Posteingänge abgerufen: Antworten, Bounces und Abmeldungen,
 * die eingingen, während die Plattform aus war, sind so verarbeitet, bevor fällige Nachfass-Mails rausgehen.
 * Erst danach startet der Versand – spätestens nach `initialSyncTimeoutMs`. Hängt ein Posteingang länger,
 * gehen Erstkontakte schon raus, Nachfass-Mails dieses Postfachs warten aber, bis sein Abruf geklappt hat.
 */
export function startWorker(ctx: AppContext, options: WorkerOptions = {}): WorkerHandle {
  const o = { ...DEFAULTS, ...options };
  // Nachfass-Mails erst, wenn der Posteingang seit diesem Start geprüft wurde – ein Abruf von vor dem
  // Herunterfahren kennt die Antworten aus der Zwischenzeit nicht.
  const startedAt = ctx.clock.now();
  const recovered = recoverInterruptedSends(ctx);
  if (recovered > 0) ctx.log.warn(`${recovered} unterbrochene Sendungen gefunden – zur Sicherheit nicht erneut gesendet.`);
  recoverInterruptedAi(ctx);

  let stopped = false;
  const loops: Loop[] = [
    startLoop(ctx, "KI", o.aiIntervalMs, Math.min(5_000, o.aiIntervalMs), () => runAiJobs(ctx)),
    startLoop(ctx, "Aufräumen", o.housekeepingIntervalMs, Math.min(60_000, o.housekeepingIntervalMs), async () => housekeeping(ctx)),
  ];
  ctx.log.info("Hintergrund-Worker gestartet – Posteingänge werden geprüft, danach startet der Versand.");

  const initialPoll = runInboxPoll(ctx, { force: true }).then(
    () => undefined,
    (err) => ctx.log.error({ err }, "Erster Abruf der Posteingänge fehlgeschlagen"),
  );
  // Der reguläre Abruf beginnt erst nach dem Start-Abruf, damit nie zwei Abrufe gleichzeitig laufen.
  void initialPoll.then(() => {
    if (!stopped) loops.push(startLoop(ctx, "Posteingang", o.inboxIntervalMs, o.inboxIntervalMs, () => runInboxPoll(ctx)));
  });

  const ready = waitAtMost(initialPoll, o.initialSyncTimeoutMs, () =>
    ctx.log.warn("Posteingänge antworten langsam – der Versand startet trotzdem. Nachfass-Mails warten, bis ihr Posteingang geprüft ist."),
  ).then(
    () =>
      new Promise<void>((resolve) => {
        if (stopped) return resolve();
        loops.push(startLoop(ctx, "Versand", o.sendIntervalMs, 0, () => runSendTick(ctx, { inboxCheckedSince: startedAt }), resolve));
        ctx.log.info("Versand gestartet.");
      }),
  );

  return {
    ready,
    async stop() {
      stopped = true;
      await Promise.all([...loops.map((l) => l.stop()), initialPoll]);
    },
  };
}
