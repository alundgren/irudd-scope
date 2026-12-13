import type { AiModelRole } from "../ai/config.ts";
import type {
  AppAiRunResult,
  AppAiStreamEvent,
  AppAiToolCallSummary,
  AppAiUsage,
} from "../contract.ts";
import type { AppSdkRpc } from "./rpc.ts";

export type {
  AiModelRole,
  AppAiRunResult as AiRunResult,
  AppAiStreamEvent as AiStreamEvent,
  AppAiToolCallSummary as AiToolCallSummary,
  AppAiUsage as AiUsage,
};

export type AiMessage = {
  readonly role: "user" | "assistant";
  readonly content: string;
};

export type AiCompleteOptions = {
  readonly role?: AiModelRole;
  readonly system?: string;
  readonly prompt?: string;
  readonly messages?: readonly AiMessage[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: AppAiStreamEvent) => void;
  readonly onDelta?: (delta: string) => void;
};

export type AiRunOptions = AiCompleteOptions & {
  readonly tools?: readonly string[];
  readonly maxSteps?: number;
  readonly onToolCall?: (event: Extract<AppAiStreamEvent, { type: "tool_call" }>) => void;
  readonly onToolResult?: (event: Extract<AppAiStreamEvent, { type: "tool_result" }>) => void;
};

export type AiRunHandle = Promise<AppAiRunResult> & {
  readonly runId: string;
  readonly abort: () => void;
  [Symbol.asyncIterator](): AsyncIterator<AppAiStreamEvent>;
};

export type AppAiClient = Readonly<{
  run(options: AiRunOptions): AiRunHandle;
  complete(options: AiCompleteOptions): Promise<AppAiRunResult>;
}>;

export function createAiEventQueue() {
  const buffered: AppAiStreamEvent[] = [];
  const waiters: ((result: IteratorResult<AppAiStreamEvent>) => void)[] = [];
  const errorWaiters: ((error: Error) => void)[] = [];
  let closed = false;
  let closeError: Error | null = null;

  return {
    push(event: AppAiStreamEvent) {
      if (closed) return;
      const waiter = waiters.shift();
      errorWaiters.shift();
      if (waiter) {
        waiter({ value: event, done: false });
      } else {
        buffered.push(event);
      }
    },
    close(error?: Error) {
      if (closed) return;
      closed = true;
      closeError = error ?? null;
      while (waiters.length > 0) {
        const resolve = waiters.shift()!;
        const reject = errorWaiters.shift()!;
        if (closeError) reject(closeError);
        else resolve({ value: undefined, done: true });
      }
    },
    iterate(): AsyncIterator<AppAiStreamEvent> {
      return {
        next() {
          if (buffered.length > 0) {
            return Promise.resolve({ value: buffered.shift()!, done: false });
          }
          if (closed) {
            if (closeError) {
              const err = closeError;
              closeError = null;
              return Promise.reject(err);
            }
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise<IteratorResult<AppAiStreamEvent>>((resolve, reject) => {
            waiters.push(resolve);
            errorWaiters.push(reject);
          });
        },
      };
    },
  };
}

export function attachAiHandle(
  promise: Promise<AppAiRunResult>,
  runId: string,
  abort: () => void,
  events: ReturnType<typeof createAiEventQueue>,
): AiRunHandle {
  const handle = promise as AiRunHandle;
  return Object.defineProperties(handle, {
    runId: { value: runId, enumerable: true },
    abort: { value: abort, enumerable: true },
    [Symbol.asyncIterator]: {
      value: () => {
        // Prevent unhandled rejection when caller consumes errors via `for await`.
        void promise.catch(() => {});
        return events.iterate();
      },
    },
  });
}

export function createLiveAi(rpc: AppSdkRpc): AppAiClient {
  function startAiRequest(method: "run" | "complete", options: AiRunOptions): AiRunHandle {
    const queue = createAiEventQueue();
    const runId = crypto.randomUUID();
    let aborted = false;
    const abort = () => {
      if (aborted) return;
      aborted = true;
      rpc.post({ type: "scope:ai-abort", runId });
    };

    if (options?.signal?.aborted) {
      const err = new Error("AI run was aborted before starting.");
      queue.close(err);
      return attachAiHandle(Promise.reject(err), runId, () => {}, queue);
    }

    const onSignalAbort = () => abort();
    options?.signal?.addEventListener("abort", onSignalAbort, { once: true });

    const unregisterStream = rpc.registerAiStream(runId, (ev) => {
      queue.push(ev);
      options?.onEvent?.(ev);
      if (ev.type === "delta") options?.onDelta?.(ev.text);
      else if (ev.type === "tool_call") options?.onToolCall?.(ev);
      else if (ev.type === "tool_result") options?.onToolResult?.(ev);
    });

    const args: Record<string, unknown> = {
      runId,
      ...(options?.role !== undefined ? { role: options.role } : {}),
      ...(options?.system !== undefined ? { system: options.system } : {}),
      ...(options?.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(options?.messages !== undefined ? { messages: options.messages } : {}),
      ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options?.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    };
    if (method === "run") {
      if (options?.tools !== undefined) args.tools = options.tools;
      if (options?.maxSteps !== undefined) args.maxSteps = options.maxSteps;
    }

    const promise = rpc
      .callCapability<AppAiRunResult>("ai", method, args)
      .then((result) => {
        queue.close();
        return result;
      })
      .catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        queue.close(err);
        throw err;
      })
      .finally(() => {
        unregisterStream();
        options?.signal?.removeEventListener("abort", onSignalAbort);
      });

    return attachAiHandle(promise, runId, abort, queue);
  }

  return Object.freeze({
    run(options: AiRunOptions): AiRunHandle {
      return startAiRequest("run", options);
    },
    complete(options: AiCompleteOptions): Promise<AppAiRunResult> {
      return startAiRequest("complete", options);
    },
  });
}
