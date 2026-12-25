import { LOCAL_SERVER_ID } from "@neotamia/ntacorn-contracts";

/**
 * Names the server an environment deploys to. GET /servers is not served before M2 (501): the local
 * server keeps its name and a remote one shows a short id, so the views around it still render.
 */
export function useServerDirectory() {
  const servers = useApiData("servers", api => api.api.v1.servers.get());
  const byId = computed(() => new Map((servers.data.value?.items ?? []).map(server => [server.id, server])));

  function serverOf(serverId: string | undefined) {
    // An environment without serverId comes from an M1 API: it runs on the local server.
    const id = serverId ?? LOCAL_SERVER_ID;
    const server = byId.value.get(id);
    const label = server?.name ?? (id === LOCAL_SERVER_ID ? "Local" : id.slice(0, 8));
    return { id, label, server, to: `/servers/${id}` };
  }

  return { servers, serverOf };
}
