import { effectiveSpendCaps, formatUsd, utcDayKey, type AppAiCapabilityConfig } from "./config.ts";
import { OpenRouterHttpError, type OpenRouterAiClient } from "./openrouter.ts";

export const INTERRUPTED_DETAIL = "interrupted, charge uncertain, no retry";

export class FatalRunError extends Error {
  readonly code: string;
  readonly denied: boolean;

  constructor(message: string, code: string, denied = false) {
    super(message);
    this.name = "FatalRunError";
    this.code = code;
    this.denied = denied;
  }
}

export function roundUsd(amount: number): number {
  return Math.max(0, Math.round(amount * 1_000_000) / 1_000_000);
}

export type SpendRecordEntry = {
  readonly dayUtc: string;
  readonly tabId: string;
  readonly runId: string;
  readonly model: string;
  readonly generationId: string | null;
  readonly costUsd: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly createdAt: number;
};

export type AiSpendTrackerDeps = {
  readonly readDailySpend: (
    tabId: string,
    dayUtc: string,
  ) => Promise<{ globalUsd: number; appUsd: number }>;
  readonly recordSpend: (entry: SpendRecordEntry) => Promise<void>;
  readonly openRouter: OpenRouterAiClient;
  readonly now: () => number;
};

export type ActiveSpendReservation = {
  readonly spendToken: symbol;
  readonly tabId: string;
  readonly runId: string;
  readonly model: string;
  readonly dayUtc: string;
  readonly runCapUsd: number;
  generationId: string | null;
  promptTokens: number;
  completionTokens: number;
  settled: boolean;
};

export type SpendCapCheckResult =
  | {
      readonly ok: true;
      readonly dayUtc: string;
      readonly caps: ReturnType<typeof effectiveSpendCaps>;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

/**
 * Tracks in-flight spend reservations, enforces per-run / per-app daily / global daily
 * spend caps, looks up OpenRouter `/generation?id=` costs, and settles aborted/errored/
 * unknown-cost steps conservatively against the remaining run budget.
 */
export class AiSpendTracker {
  private readonly pendingSpend = new Map<
    symbol,
    { readonly tabId: string; readonly dayUtc: string; readonly amountUsd: number }
  >();

  constructor(private readonly deps: AiSpendTrackerDeps) {}

  reservedSpendFor(tabId: string, dayUtc: string): { globalUsd: number; appUsd: number } {
    let globalUsd = 0;
    let appUsd = 0;
    for (const entry of this.pendingSpend.values()) {
      if (entry.dayUtc !== dayUtc) continue;
      globalUsd += entry.amountUsd;
      if (entry.tabId === tabId) appUsd += entry.amountUsd;
    }
    return { globalUsd, appUsd };
  }

  async checkCaps(input: {
    readonly tabId: string;
    readonly globalDailyCapUsd: number;
    readonly appAiConfig: AppAiCapabilityConfig;
    readonly runSpentUsd: number;
  }): Promise<SpendCapCheckResult> {
    const stepNow = this.deps.now();
    const dayUtc = utcDayKey(stepNow);
    const caps = effectiveSpendCaps(input.globalDailyCapUsd, input.appAiConfig);
    const dailyPersisted = await this.deps.readDailySpend(input.tabId, dayUtc);
    const pending = this.reservedSpendFor(input.tabId, dayUtc);
    const daily = {
      globalUsd: dailyPersisted.globalUsd + pending.globalUsd,
      appUsd: dailyPersisted.appUsd + pending.appUsd,
    };
    const epsilon = 1e-12;
    if (caps.runCapUsd - input.runSpentUsd <= epsilon) {
      return {
        ok: false,
        error: `Per-run spend cap (${formatUsd(caps.runCapUsd)}) reached.`,
      };
    }
    if (caps.appDailyCapUsd - daily.appUsd <= epsilon) {
      return {
        ok: false,
        error: `Per-app daily spend cap (${formatUsd(caps.appDailyCapUsd)}) reached.`,
      };
    }
    if (caps.globalDailyCapUsd - daily.globalUsd <= epsilon) {
      return {
        ok: false,
        error: `Global daily spend cap (${formatUsd(caps.globalDailyCapUsd)}) reached.`,
      };
    }
    return { ok: true, dayUtc, caps };
  }

  reserve(input: {
    readonly label: string;
    readonly tabId: string;
    readonly runId: string;
    readonly model: string;
    readonly dayUtc: string;
    readonly runCapUsd: number;
    readonly runSpentUsd: number;
  }): ActiveSpendReservation {
    const remainingRunBudget = roundUsd(input.runCapUsd - input.runSpentUsd);
    const spendToken = Symbol(input.label);
    this.pendingSpend.set(spendToken, {
      tabId: input.tabId,
      dayUtc: input.dayUtc,
      amountUsd: remainingRunBudget,
    });
    return {
      spendToken,
      tabId: input.tabId,
      runId: input.runId,
      model: input.model,
      dayUtc: input.dayUtc,
      runCapUsd: input.runCapUsd,
      generationId: null,
      promptTokens: 0,
      completionTokens: 0,
      settled: false,
    };
  }

  async settleExact(input: {
    readonly reservation: ActiveSpendReservation;
    readonly costUsd: number;
    readonly generationId: string | null;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly getRunSpentUsd: () => number;
    readonly setRunSpentUsd: (nextUsd: number) => void;
  }): Promise<void> {
    const { reservation } = input;
    reservation.settled = true;
    input.setRunSpentUsd(roundUsd(input.getRunSpentUsd() + input.costUsd));
    try {
      await this.deps.recordSpend({
        dayUtc: reservation.dayUtc,
        tabId: reservation.tabId,
        runId: reservation.runId,
        model: reservation.model,
        generationId: input.generationId,
        costUsd: input.costUsd,
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        createdAt: this.deps.now(),
      });
    } finally {
      this.pendingSpend.delete(reservation.spendToken);
    }
  }

  async settleFallback(input: {
    readonly reservation: ActiveSpendReservation;
    readonly apiKey: string;
    readonly alreadyLookedUp: boolean;
    readonly getRunSpentUsd: () => number;
    readonly setRunSpentUsd: (nextUsd: number) => void;
  }): Promise<number> {
    const { reservation } = input;
    if (reservation.settled) return 0;
    reservation.settled = true;
    try {
      let settledCost: number | null = null;
      if (!input.alreadyLookedUp && reservation.generationId) {
        settledCost = await this.deps.openRouter
          .lookupGenerationCost({
            apiKey: input.apiKey,
            generationId: reservation.generationId,
          })
          .catch(() => null);
      }
      if (settledCost === null) {
        settledCost = roundUsd(reservation.runCapUsd - input.getRunSpentUsd());
      }
      input.setRunSpentUsd(roundUsd(input.getRunSpentUsd() + settledCost));
      await this.deps
        .recordSpend({
          dayUtc: reservation.dayUtc,
          tabId: reservation.tabId,
          runId: reservation.runId,
          model: reservation.model,
          generationId: reservation.generationId,
          costUsd: settledCost,
          promptTokens: reservation.promptTokens,
          completionTokens: reservation.completionTokens,
          createdAt: this.deps.now(),
        })
        .catch(() => {});
      return settledCost;
    } finally {
      this.pendingSpend.delete(reservation.spendToken);
    }
  }

  async settleFailure(input: {
    readonly reservation: ActiveSpendReservation;
    readonly failure: unknown;
    readonly apiKey: string;
    readonly getRunSpentUsd: () => number;
    readonly setRunSpentUsd: (nextUsd: number) => void;
  }): Promise<number> {
    const { reservation, failure } = input;
    if (reservation.settled) return 0;
    if (
      failure instanceof OpenRouterHttpError &&
      failure.status >= 400 &&
      failure.status < 500 &&
      !failure.generationId &&
      !reservation.generationId
    ) {
      reservation.settled = true;
      this.pendingSpend.delete(reservation.spendToken);
      return 0;
    }
    return this.settleFallback({
      reservation,
      apiKey: input.apiKey,
      alreadyLookedUp: false,
      getRunSpentUsd: input.getRunSpentUsd,
      setRunSpentUsd: input.setRunSpentUsd,
    });
  }

  release(reservation: ActiveSpendReservation): void {
    this.pendingSpend.delete(reservation.spendToken);
  }
}
