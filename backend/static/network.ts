import dgram from "node:dgram";
import os from "node:os";

import type { LanCandidate } from "../types";

interface RawInterfaceEntry {
  name: string;
  ip: string;
  isPointToPoint: boolean;
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => Number(part));
  if (octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
    return null;
  }
  return octets;
}

function isPrivate(octets: number[]): boolean {
  const [a, b] = octets;
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isFakeIpTunRange(octets: number[]): boolean {
  const [a, b] = octets;
  return a === 198 && (b === 18 || b === 19);
}

function isCgnatOverlay(octets: number[]): boolean {
  const [a, b] = octets;
  return a === 100 && b >= 64 && b <= 127;
}

function isUsableLanIpv4(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0) return false;
  if (a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a >= 224) return false;
  return !isFakeIpTunRange(octets);
}

function isVirtualInterface(name: string): boolean {
  const lower = name.toLowerCase();
  return [
    "lo",
    "utun",
    "tun",
    "tap",
    "bridge",
    "docker",
    "veth",
    "virbr",
    "vmnet",
    "vboxnet",
    "awdl",
    "llw",
    "anpi",
    "tailscale",
    "wg",
    "zt",
  ].some((prefix) => lower.startsWith(prefix));
}

/** Probes the OS routing table without sending any network packets. */
function probeDefaultRouteIpv4(): Promise<string | null> {
  const targets: Array<[string, number]> = [
    ["8.8.8.8", 80],
    ["1.1.1.1", 80],
    ["223.5.5.5", 80],
  ];
  return new Promise((resolve) => {
    let index = 0;
    const attempt = () => {
      if (index >= targets.length) {
        resolve(null);
        return;
      }
      const [host, port] = targets[index];
      index += 1;
      const socket = dgram.createSocket("udp4");
      let settled = false;
      const finish = (value: string | null) => {
        if (settled) return;
        settled = true;
        try {
          socket.close();
        } catch {
          // Already closed.
        }
        if (value) resolve(value);
        else attempt();
      };
      socket.once("error", () => finish(null));
      socket.connect(port, host, () => {
        const address = socket.address();
        if (typeof address === "object" && address && "address" in address) {
          const ip = address.address;
          const octets = parseIpv4(ip);
          if (
            octets &&
            isUsableLanIpv4(octets) &&
            !isCgnatOverlay(octets)
          ) {
            finish(ip);
            return;
          }
        }
        finish(null);
      });
      setTimeout(() => finish(null), 1_000).unref();
    };
    attempt();
  });
}

function enumerateInterfaces(): RawInterfaceEntry[] {
  const result: RawInterfaceEntry[] = [];
  const interfaces = os.networkInterfaces();
  for (const [name, addresses] of Object.entries(interfaces)) {
    for (const address of addresses ?? []) {
      if (address.family !== "IPv4") continue;
      if (address.internal) continue;
      const octets = parseIpv4(address.address);
      if (!octets || !isUsableLanIpv4(octets)) continue;
      result.push({
        name,
        ip: address.address,
        isPointToPoint: isVirtualInterface(name),
      });
    }
  }
  return result;
}

function interfaceScore(
  name: string,
  ip: string,
  isPointToPoint: boolean,
  routed: string | null,
): number {
  const octets = parseIpv4(ip) ?? [0, 0, 0, 0];
  let score = 0;
  const virtual = isVirtualInterface(name) || isPointToPoint;
  score += virtual ? -200 : 100;
  if (isPrivate(octets)) score += 80;
  else if (isCgnatOverlay(octets)) score -= 40;
  if (!virtual && routed === ip) score += 40;
  if (
    name === "en0" ||
    name.startsWith("eth") ||
    name.startsWith("wlan") ||
    name.startsWith("wl")
  ) {
    score += 15;
  }
  return score;
}

export async function detectLanCandidates(): Promise<LanCandidate[]> {
  const routed = await probeDefaultRouteIpv4();
  const entries = enumerateInterfaces();
  const seenIps = new Set(entries.map((entry) => entry.ip));
  if (routed && !seenIps.has(routed)) {
    entries.push({ name: "default-route", ip: routed, isPointToPoint: false });
  }
  entries.sort((a, b) => {
    const scoreA = interfaceScore(a.name, a.ip, a.isPointToPoint, routed);
    const scoreB = interfaceScore(b.name, b.ip, b.isPointToPoint, routed);
    if (scoreA !== scoreB) return scoreB - scoreA;
    if (a.name !== b.name) return a.name.localeCompare(b.name);
    return a.ip.localeCompare(b.ip);
  });
  const seen = new Set<string>();
  const candidates: LanCandidate[] = [];
  for (const entry of entries) {
    if (seen.has(entry.ip)) continue;
    seen.add(entry.ip);
    candidates.push({
      ip: entry.ip,
      interface: entry.name,
      isPreferred: candidates.length === 0,
    });
  }
  return candidates;
}

export interface ResolvedHost {
  host: string;
  lanAvailable: boolean;
  candidates: LanCandidate[];
}

export async function resolveAdvertisedHost(
  bindLan: boolean,
  hostOverride: string | null | undefined,
): Promise<ResolvedHost> {
  const candidates = await detectLanCandidates();
  const custom = hostOverride?.trim();
  if (custom) {
    return {
      host: custom,
      lanAvailable:
        bindLan &&
        custom !== "127.0.0.1" &&
        custom.toLowerCase() !== "localhost",
      candidates,
    };
  }
  if (!bindLan) {
    return { host: "127.0.0.1", lanAvailable: false, candidates };
  }
  const preferred = candidates[0];
  if (preferred) {
    return { host: preferred.ip, lanAvailable: true, candidates };
  }
  return { host: "127.0.0.1", lanAvailable: false, candidates };
}

export const networkInternals = { interfaceScore, isUsableLanIpv4, isVirtualInterface };
