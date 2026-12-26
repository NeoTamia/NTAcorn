// A TCP forwarder for node 2 of the M4 acceptance (tests/m4/agent.override.yaml):
//
//   bun forward.ts <local port> <target host>:<target port>
//
// The join command the UI shows names the API by its public URL, under *.localhost in this run. Bun
// resolves every *.localhost name to the loopback (RFC 6761), whatever /etc/hosts says, so the agent
// would call itself. This forwarder shares the agent's network namespace and relays the loopback
// port to the instance's edge, which still gets the original TLS name (SNI): it stands in for the
// DNS record a real node resolves. TLS is not terminated here.
const [localPort, target] = Bun.argv.slice(2);
const [targetHost, targetPort] = (target ?? "").split(":");
if (!localPort || !targetHost || !targetPort) throw new Error("usage: forward.ts <port> <host>:<port>");

interface Pipe {
  upstream?: import("bun").Socket<undefined> | undefined;
  pending: Uint8Array[];
}

const listen = (hostname: string) =>
  Bun.listen<Pipe>({
    hostname,
    port: Number(localPort),
    socket: {
      async open(client) {
        client.data = { pending: [] };
        try {
          client.data.upstream = await Bun.connect({
            hostname: targetHost,
            port: Number(targetPort),
            socket: {
              data: (_socket, chunk) => void client.write(chunk),
              close: () => void client.end(),
              error: () => void client.end(),
            },
          });
          for (const chunk of client.data.pending) client.data.upstream.write(chunk);
          client.data.pending = [];
        } catch {
          client.end();
        }
      },
      data(client, chunk) {
        if (client.data.upstream) client.data.upstream.write(chunk);
        else client.data.pending.push(new Uint8Array(chunk));
      },
      close: client => void client.data.upstream?.end(),
      error: client => void client.data.upstream?.end(),
    },
  });

listen("127.0.0.1");
// The container may have no IPv6 loopback: Bun then falls back to 127.0.0.1 by itself.
try {
  listen("::1");
} catch {}
console.info(`forwarding 127.0.0.1:${localPort} to ${targetHost}:${targetPort}`);
