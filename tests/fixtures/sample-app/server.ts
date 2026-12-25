// Sample application deployed by the NTAcorn integration tests: answers /health and echoes the
// deployment identity the platform injects.
const port = Number(process.env.PORT ?? 3000);

Bun.serve({
  port,
  fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return new Response("ok\n");
    return Response.json({ app: "sample-app", deployment: process.env.ACORN_DEPLOYMENT_ID ?? null });
  },
});

console.info(`sample-app listening on ${port}`);
