// Shared WebMCP stand-in installed on both `navigator.modelContext` (W3C draft) and
// `document.modelContext` (used by `@ui-sdk/web`'s `registerTools`).
// Bundled into the shared ui-sdk chunk so `runtime.js` and `app.js` share one registry
// and active `causeId` inside each sandboxed frame.

import {
  isUiSdkToolName,
  MAX_WEBMCP_CUSTOM_TOOLS,
  MAX_WEBMCP_DESCRIPTION_CHARS,
  sanitizeWebMcpInputSchema,
  type RawReportedWebMcpTool,
  type UiSdkToolName,
} from "./webmcp-contract.ts";

export type WebMcpExecuteContext = {
  readonly signal?: AbortSignal;
};

export type WebMcpToolDefinition = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
  readonly execute: (input: Record<string, unknown>, context?: WebMcpExecuteContext) => unknown;
};

export type WebMcpRegisterOptions = {
  readonly signal?: AbortSignal;
};

export type WebMcpRegistrationHandle = {
  readonly unregister: () => void;
};

export type ModelContextLike = {
  registerTool: (
    tool: WebMcpToolDefinition,
    options?: WebMcpRegisterOptions,
  ) => Promise<WebMcpRegistrationHandle | void> | WebMcpRegistrationHandle | void;
  unregisterTool?: (name: string) => void | Promise<void>;
  provideContext?: (input: { tools?: readonly WebMcpToolDefinition[] }) => void | Promise<void>;
  clearContext?: () => void | Promise<void>;
};

export type WebMcpRegistrySnapshot = {
  readonly uiTools: RawReportedWebMcpTool[];
  readonly appTools: RawReportedWebMcpTool[];
};

const SCOPE_WEBMCP_MARKER = Symbol.for("scope.webmcp.registry");

let activeCauseId: string | null = null;

/** Returns the active live-drive `causeId` if a driven UI step or WebMCP tool is running. */
export function getActiveCauseId(): string | null {
  return activeCauseId;
}

/** Runs `fn` while tagging downstream `@scope/app` capability calls with `causeId`. */
export async function runWithCauseId<T>(causeId: string, fn: () => Promise<T>): Promise<T> {
  const previous = activeCauseId;
  activeCauseId = causeId;
  try {
    return await fn();
  } finally {
    activeCauseId = previous;
  }
}

export type WebMcpRegistryController = {
  readonly modelContext: ModelContextLike;
  readonly snapshot: () => WebMcpRegistrySnapshot;
  readonly onChange: (listener: (snapshot: WebMcpRegistrySnapshot) => void) => () => void;
  readonly withUiSdkRegistration: <T>(fn: () => T) => T;
  readonly hasUiTool: (name: UiSdkToolName) => boolean;
  readonly executeUiTool: (
    name: UiSdkToolName,
    input: Record<string, unknown>,
    context?: WebMcpExecuteContext,
  ) => Promise<unknown>;
  readonly hasAppTool: (name: string) => boolean;
  readonly executeAppTool: (
    name: string,
    input: Record<string, unknown>,
    context?: WebMcpExecuteContext,
  ) => Promise<unknown>;
};

function isNativeModelContext(value: unknown): value is ModelContextLike {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as { registerTool?: unknown }).registerTool === "function" &&
    !(value as Record<symbol, unknown>)[SCOPE_WEBMCP_MARKER]
  );
}

function attachModelContext(target: object | undefined, registry: ModelContextLike): void {
  if (!target) return;
  try {
    Object.defineProperty(target, "modelContext", {
      value: registry,
      configurable: true,
      writable: true,
      enumerable: true,
    });
  } catch {
    try {
      (target as { modelContext?: ModelContextLike }).modelContext = registry;
    } catch {
      // Non-configurable native host property; best effort only.
    }
  }
}

function toReportedTool(tool: WebMcpToolDefinition): RawReportedWebMcpTool {
  const description =
    typeof tool.description === "string"
      ? tool.description.slice(0, MAX_WEBMCP_DESCRIPTION_CHARS)
      : "";
  const inputSchema = sanitizeWebMcpInputSchema(tool.inputSchema) ?? {
    type: "object",
    properties: {},
  };
  return { name: tool.name, description, inputSchema };
}

/**
 * Creates and installs one shared WebMCP `modelContext` registry on both
 * `navigator.modelContext` and `document.modelContext`, defensively wrapping any
 * pre-existing native `modelContext`.
 */
export function installWebMcpRegistry(
  targets: {
    readonly navigator?: object;
    readonly document?: object;
  } = {
    navigator: typeof navigator !== "undefined" ? navigator : undefined,
    document: typeof document !== "undefined" ? document : undefined,
  },
): WebMcpRegistryController {
  const existingNav = (targets.navigator as { modelContext?: unknown } | undefined)?.modelContext;
  const existingDoc = (targets.document as { modelContext?: unknown } | undefined)?.modelContext;
  const nativeContexts: ModelContextLike[] = [];
  if (isNativeModelContext(existingNav)) nativeContexts.push(existingNav);
  if (isNativeModelContext(existingDoc) && existingDoc !== existingNav) {
    nativeContexts.push(existingDoc);
  }

  const uiTools = new Map<UiSdkToolName, WebMcpToolDefinition>();
  const appTools = new Map<string, WebMcpToolDefinition>();
  const contextToolNames = new Set<string>();
  const listeners = new Set<(snapshot: WebMcpRegistrySnapshot) => void>();
  let registeringUiSdk = false;
  let notifyQueued = false;

  const snapshot = (): WebMcpRegistrySnapshot => ({
    uiTools: [...uiTools.values()].map(toReportedTool),
    appTools: [...appTools.values()].slice(0, MAX_WEBMCP_CUSTOM_TOOLS + 16).map(toReportedTool),
  });

  const emitChange = () => {
    if (notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      const snap = snapshot();
      for (const listener of listeners) {
        try {
          listener(snap);
        } catch {
          // Isolate listener errors.
        }
      }
    });
  };

  const removeAppTool = (name: string) => {
    const deleted = appTools.delete(name);
    contextToolNames.delete(name);
    for (const native of nativeContexts) {
      try {
        void native.unregisterTool?.(name);
      } catch {
        // Ignore native cleanup errors.
      }
    }
    if (deleted) emitChange();
  };

  const modelContext: ModelContextLike & { [SCOPE_WEBMCP_MARKER]: true } = {
    [SCOPE_WEBMCP_MARKER]: true,
    registerTool(
      tool: WebMcpToolDefinition,
      options?: WebMcpRegisterOptions,
    ): Promise<WebMcpRegistrationHandle> {
      if (!tool || typeof tool !== "object") {
        return Promise.reject(new TypeError("WebMCP registerTool requires a tool object."));
      }
      if (typeof tool.name !== "string" || typeof tool.execute !== "function") {
        return Promise.reject(
          new TypeError("WebMCP registerTool requires a string name and execute function."),
        );
      }
      const signal = options?.signal;
      if (signal?.aborted) {
        return Promise.resolve({ unregister: () => {} });
      }

      if (registeringUiSdk && isUiSdkToolName(tool.name)) {
        const uiName = tool.name;
        uiTools.set(uiName, tool);
        const unregister = () => {
          if (uiTools.get(uiName) === tool) {
            uiTools.delete(uiName);
            emitChange();
          }
        };
        signal?.addEventListener("abort", unregister, { once: true });
        for (const native of nativeContexts) {
          try {
            void Promise.resolve(native.registerTool(tool, options)).catch(() => {});
          } catch {
            // Ignore native wrapper failures.
          }
        }
        emitChange();
        return Promise.resolve({ unregister });
      }

      const name = tool.name;
      appTools.set(name, tool);
      const unregister = () => {
        if (appTools.get(name) === tool) removeAppTool(name);
      };
      signal?.addEventListener("abort", unregister, { once: true });
      for (const native of nativeContexts) {
        try {
          void Promise.resolve(native.registerTool(tool, options)).catch(() => {});
        } catch {
          // Ignore native wrapper failures.
        }
      }
      emitChange();
      return Promise.resolve({ unregister });
    },

    unregisterTool(name: string): void {
      if (typeof name !== "string") return;
      removeAppTool(name);
    },

    provideContext(input: { tools?: readonly WebMcpToolDefinition[] }): void {
      for (const prevName of contextToolNames) {
        appTools.delete(prevName);
      }
      contextToolNames.clear();
      const nextTools = Array.isArray(input?.tools) ? input.tools : [];
      for (const tool of nextTools) {
        if (!tool || typeof tool !== "object") continue;
        if (typeof tool.name !== "string" || typeof tool.execute !== "function") continue;
        appTools.set(tool.name, tool);
        contextToolNames.add(tool.name);
      }
      for (const native of nativeContexts) {
        try {
          void native.provideContext?.(input);
        } catch {
          // Ignore native wrapper failures.
        }
      }
      emitChange();
    },

    clearContext(): void {
      let changed = false;
      for (const name of contextToolNames) {
        if (appTools.delete(name)) changed = true;
      }
      contextToolNames.clear();
      for (const native of nativeContexts) {
        try {
          void native.clearContext?.();
        } catch {
          // Ignore native wrapper failures.
        }
      }
      if (changed) emitChange();
    },
  };

  attachModelContext(targets.navigator, modelContext);
  attachModelContext(targets.document, modelContext);

  return {
    modelContext,
    snapshot,
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    withUiSdkRegistration(fn) {
      const previous = registeringUiSdk;
      registeringUiSdk = true;
      try {
        return fn();
      } finally {
        registeringUiSdk = previous;
      }
    },
    hasUiTool: (name) => uiTools.has(name),
    async executeUiTool(name, input, context) {
      const tool = uiTools.get(name);
      if (!tool) throw new Error(`UI tool "ui_${name}" is not registered in this frame.`);
      return await tool.execute(input, context);
    },
    hasAppTool: (name) => appTools.has(name),
    async executeAppTool(name, input, context) {
      const tool = appTools.get(name);
      if (!tool) throw new Error(`Custom tool "app_${name}" is not registered in this frame.`);
      return await tool.execute(input, context);
    },
  };
}

let defaultController: WebMcpRegistryController | null = null;

/** Installs or returns the singleton WebMCP registry for the current frame. */
export function ensureFrameWebMcpRegistry(): WebMcpRegistryController {
  if (!defaultController) {
    defaultController = installWebMcpRegistry();
  }
  return defaultController;
}
