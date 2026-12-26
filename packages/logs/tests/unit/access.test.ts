import { describe, expect, test } from "bun:test";
import { createAccessLogAggregator, hostOf } from "@/access";

const T0 = Date.UTC(2026, 11, 26, 10, 0, 0);

/** A Caddy access log entry, as acorn-caddy writes it. */
function entry(options: { at: number; host: string; status?: number; size?: number; durationMs?: number }): string {
  return JSON.stringify({
    level: "info",
    ts: options.at / 1000,
    logger: "http.log.access.log0",
    msg: "handled request",
    request: { remote_ip: "10.0.0.1", proto: "HTTP/1.1", method: "GET", host: options.host, uri: "/" },
    bytes_read: 0,
    duration: (options.durationMs ?? 10) / 1000,
    size: options.size ?? 100,
    status: options.status ?? 200,
  });
}

describe("createAccessLogAggregator", () => {
  test("aggregates requests, statuses, bytes and p95 per host and complete minute", () => {
    let now = T0 + 3 * 60_000;
    const aggregator = createAccessLogAggregator({ now: () => now });
    for (let index = 0; index < 100; index += 1)
      aggregator.add(entry({ at: T0 + index * 100, host: "Shop.Example.com:443", durationMs: index + 1 }));
    aggregator.add(entry({ at: T0 + 500, host: "shop.example.com", status: 404, size: 10 }));
    aggregator.add(entry({ at: T0 + 700, host: "shop.example.com", status: 502, size: 0 }));
    aggregator.add(entry({ at: T0 + 800, host: "shop.example.com", status: 301 }));
    aggregator.add(entry({ at: T0 + 60_500, host: "api.example.com" }));
    // The current minute is not complete yet.
    aggregator.add(entry({ at: now + 1, host: "api.example.com" }));

    const minutes = aggregator.minutes();
    expect(minutes).toHaveLength(2);
    expect(minutes[0]).toMatchObject({
      host: "shop.example.com",
      minute: new Date(T0).toISOString(),
      requests: 103,
      status2xx: 100,
      status3xx: 1,
      status4xx: 1,
      status5xx: 1,
      bytesOut: 100 * 100 + 10 + 100,
    });
    // Nearest rank 98 of 103 durations (1 to 100 ms, three more of 10 ms).
    expect(minutes[0]?.p95Ms).toBe(95);
    expect(minutes[1]).toMatchObject({ host: "api.example.com", minute: new Date(T0 + 60_000).toISOString() });
    expect(aggregator.minutes(new Date(T0 + 60_000).toISOString()).map(minute => minute.host)).toEqual([
      "api.example.com",
    ]);
    now += 60_000;
    expect(aggregator.minutes(new Date(T0 + 120_000).toISOString())).toHaveLength(1);
    aggregator.prune(new Date(T0 + 60_000).toISOString());
    expect(aggregator.minutes().map(minute => minute.minute)).not.toContain(new Date(T0).toISOString());
  });

  test("skips what is not an access log entry and bounds the hosts of a minute", () => {
    const aggregator = createAccessLogAggregator({ now: () => T0 + 120_000, maxHostsPerMinute: 2 });
    aggregator.add("not json");
    aggregator.add(JSON.stringify({ logger: "http.handlers.reverse_proxy", ts: T0 / 1000 }));
    aggregator.add(entry({ at: T0, host: "[::1]:443" }));
    aggregator.add(entry({ at: T0, host: "a.example.com" }));
    aggregator.add(entry({ at: T0, host: "b.example.com" }));
    aggregator.add(entry({ at: T0, host: "c.example.com" }));
    expect(aggregator.skipped).toBe(4);
    expect(aggregator.minutes().map(minute => minute.host)).toEqual(["a.example.com", "b.example.com"]);
  });

  test("forgets minutes older than its retention", () => {
    const aggregator = createAccessLogAggregator({ now: () => T0 + 4 * 3_600_000 });
    aggregator.add(entry({ at: T0, host: "old.example.com" }));
    expect(aggregator.minutes()).toEqual([]);
    expect(aggregator.skipped).toBe(1);
  });
});

describe("hostOf", () => {
  test("normalizes the Host header", () => {
    expect(hostOf("WWW.Example.com.:8443")).toBe("www.example.com");
    expect(hostOf("web.ntacorn.localhost")).toBe("web.ntacorn.localhost");
    expect(hostOf("bad host")).toBeUndefined();
    expect(hostOf("")).toBeUndefined();
  });
});
