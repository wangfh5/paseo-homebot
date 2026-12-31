import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type PaseoApi = PluginHandlerContext["paseo"];

// Plugin code gets the Paseo API only inside a hook, RPC or tool call. Every one carries a long-lived
// handle (see lasting-paseo.ts), so the first one seen is kept. After a daemon restart with no app open, nothing calls in, so the
// plugin connects to its own daemon as a client instead.

let captured: PaseoApi | null = null;
let self: { api: PaseoApi; close: () => unknown } | null = null;
let onReady: () => void = () => {};
let timer: ReturnType<typeof setTimeout> | undefined;
const loadedAt = Date.now();

export const currentHandle = () => captured ?? self?.api ?? null;

export function onFirstHandle(fn: () => void) {
  onReady = fn;
}

export function capture(paseo: PaseoApi) {
  if (captured) return;
  captured = paseo;
  if (!self) onReady();
}

/** If nothing was captured 5 s after start and `wanted()` holds, connect to this daemon as a client. */
export function selfConnectSoon(wanted: () => boolean) {
  if (captured || self || timer) return;
  timer = setTimeout(
    () => {
      timer = undefined;
      if (captured || self || !wanted()) return;
      selfConnect().catch((error) => console.log("[homebot] self-connect failed; waiting for a hook or RPC:", String(error)));
    },
    Math.max(0, loadedAt + 5000 - Date.now()),
  );
}

export function closeSelfConnection() {
  clearTimeout(timer);
  void self?.close();
  self = null;
}

// The daemon's own client package, resolved at run time: a non-literal name keeps the bundler out.
const CLIENT_PKG = "@getpaseo/client";

/**
 * A connected client of this daemon (the daemon's own `DaemonClient`), for what the plugin SDK does not offer:
 * the plugin's self-connection, and schedules (see schedules.ts). `name` tags the client id.
 */
export async function connectDaemon(name: string) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const listen = (JSON.parse(readFileSync(join(home, "paseo.pid"), "utf8")) as { listen?: string | null }).listen;
  if (!listen || !/^[\w.[\]:-]+:\d+$/.test(listen)) throw new Error(`no TCP listen address (${listen})`);
  const { DaemonClient } = require(`${CLIENT_PKG}/internal/daemon-client`);
  const client = new DaemonClient({
    url: `ws://${listen}/ws`,
    clientId: `homebot-${name}-${Date.now()}`,
    clientType: "cli",
    reconnect: { enabled: true },
    // Accepted by a password-protected daemon from the same machine.
    localCredential: () => {
      try {
        return readFileSync(join(home, "local-credential"), "utf8").trim();
      } catch {
        return undefined;
      }
    },
  });
  await client.connect();
  return { client, listen };
}

async function selfConnect() {
  const { client, listen } = await connectDaemon("self");
  const { createPaseoApi } = require(CLIENT_PKG);
  if (captured) return void client.close();
  self = { api: createPaseoApi(client) as PaseoApi, close: () => client.close() };
  console.log(`[homebot] self-connected to ${listen}`);
  onReady();
}
