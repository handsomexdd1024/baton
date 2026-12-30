import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/** The Paseo API type carried by plugin hook and RPC handler contexts. */
export type PaseoApi = PluginHandlerContext["paseo"];
/** A handler context (or any object) that carries the active Paseo API. */
export type PaseoCarrier = { paseo: PaseoApi };
/** A concrete Paseo agent handle, inferred from the installed SDK. */
export type PaseoAgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
/** A live agent snapshot, as returned by handle.current(). */
export type PaseoAgentSnapshot = NonNullable<ReturnType<PaseoAgentHandle["current"]>>;
/** One entry from `paseo.agents.subscribe(...)`. */
export type PaseoAgentUpdate = Parameters<
  Parameters<PaseoApi["agents"]["subscribe"]>[0]
>[0];

type Listener = (paseo: PaseoApi) => void;

let serverActive: PaseoApi | null = null;
let active: PaseoApi | null = null;
const listeners = new Set<Listener>();

function clientOf(host: PaseoApi | PaseoCarrier): PaseoApi {
  return "paseo" in host ? host.paseo : host;
}

function currentActive(): PaseoApi | null {
  return serverActive ?? active;
}

function notifyListeners(next: PaseoApi): void {
  for (const listener of [...listeners]) {
    try {
      listener(next);
    } catch (error) {
      console.warn("[orchestrator] live Paseo listener failed:", error);
    }
  }
}

/**
 * Registers the long-lived server-scoped Paseo API (`server.paseo`, introduced
 * in Paseo 0.23.0). Once registered, `livePaseo()` / `tryLivePaseo()` always
 * prefer it over caller-scoped handler contexts, and `capturing(context)` will
 * not overwrite it or re-fire listeners with short-lived handler clients.
 */
export function capturingServer(host: PaseoApi): PaseoApi;
export function capturingServer<T extends PaseoCarrier>(host: T): T;
export function capturingServer(
  host: PaseoApi | PaseoCarrier,
): PaseoApi | PaseoCarrier {
  const next = clientOf(host);
  serverActive = next;
  notifyListeners(next);
  return host;
}

/**
 * Remembers the Paseo API carried by a plugin handler/hook context so timers and
 * background callbacks can reach it through livePaseo(). Accepts either the
 * PaseoApi itself or a context object with a `paseo` field; returns its input so
 * callers can wrap a context inline (`const ctx = capturing(ctx)`).
 *
 * When a long-lived server-scoped client has already been registered via
 * `capturingServer()`, this is a no-op (returning `host` unchanged) so
 * caller-scoped `context.paseo` never replaces `server.paseo`.
 */
export function capturing(host: PaseoApi): PaseoApi;
export function capturing<T extends PaseoCarrier>(host: T): T;
export function capturing(host: PaseoApi | PaseoCarrier): PaseoApi | PaseoCarrier {
  if (serverActive !== null) {
    return host;
  }
  const next = clientOf(host);
  active = next;
  notifyListeners(next);
  return host;
}

/** Returns the active Paseo API (preferring `server.paseo`). Throws when none exists yet. */
export function livePaseo(): PaseoApi {
  const current = currentActive();
  if (current === null) {
    throw new Error(
      "No active Paseo client has been captured. Call capturingServer(server.paseo) or capturing(host) from a plugin hook or RPC handler before invoking the host driver.",
    );
  }
  return current;
}

/** Like livePaseo(), but returns null before a context has been captured. */
export function tryLivePaseo(): PaseoApi | null {
  return currentActive();
}

/** Subscribes to (re)captures. Fires immediately when a client is available. */
export function onLivePaseo(listener: Listener): () => void {
  listeners.add(listener);
  const current = currentActive();
  if (current !== null) {
    try {
      listener(current);
    } catch (error) {
      console.warn("[orchestrator] live Paseo listener failed:", error);
    }
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Clears the long-lived server-scoped client (optionally only when it matches `host`). */
export function clearServerPaseo(host?: PaseoApi | PaseoCarrier): void {
  if (host !== undefined && clientOf(host) !== serverActive) return;
  serverActive = null;
}

/** Clears captured clients (both server-scoped and fallback when called with no args). */
export function clearLivePaseo(host?: PaseoApi | PaseoCarrier): void {
  if (host === undefined) {
    serverActive = null;
    active = null;
    return;
  }
  const target = clientOf(host);
  if (serverActive === target) {
    serverActive = null;
  }
  if (active === target) {
    active = null;
  }
}

/** True when a server-scoped or fallback plugin client is currently available. */
export function hasLivePaseo(): boolean {
  return currentActive() !== null;
}
