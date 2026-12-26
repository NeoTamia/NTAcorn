import type { DopplerSettings, ResolvedSecret, SecretProvider, SecretProviderScope } from "@neotamia/ntacorn-contracts";
import {
  baseUrl,
  checkStatus,
  createJsonClient,
  notFound,
  record,
  requireScope,
  tested,
  unavailable,
  type ProviderOptions,
} from "../support";

// Doppler: the service token as Bearer, `GET /v3/configs/config/secrets?project&config` of the
// binding, once per resolve; the ref key is the secret name and its value the computed one (Doppler
// references expanded). Doppler gives no version: the snapshot keeps an HMAC fingerprint (M5-B),
// and a ref pinned to a version is refused. `fetch` only (M5-C). Errors are SECRET_NOT_FOUND or
// SECRET_PROVIDER_UNAVAILABLE, never with a value or a credential in their message.

export type DopplerScope = Extract<SecretProviderScope, { kind: "doppler" }>;
export type DopplerProviderOptions = ProviderOptions<DopplerSettings, DopplerScope>;

const DEFAULT_API_URL = "https://api.doppler.com";
const KIND = "doppler";

export function createDopplerProvider(options: DopplerProviderOptions): SecretProvider {
  const api = baseUrl(options.settings.apiUrl ?? DEFAULT_API_URL);
  const call = createJsonClient(KIND, options);
  const headers = { authorization: `Bearer ${options.settings.token}` };

  return {
    kind: KIND,
    async resolve(refs, ctx) {
      if (refs.length === 0) return [];
      const pinned = refs.find(ref => ref.version !== undefined);
      if (pinned) throw notFound(KIND, `${pinned.key}@${pinned.version}`);
      const scope = await requireScope(KIND, options.scopeFor, ctx.environmentId);
      const query = new URLSearchParams({ project: scope.project, config: scope.config });
      const answer = await call(`${api}/v3/configs/config/secrets?${query}`, { headers, signal: ctx.signal });
      if (answer.status === 404) throw unavailable(KIND, "does not know the bound project or config");
      checkStatus(KIND, answer, "read");
      const secrets = record(record(answer.body)?.secrets);
      if (!secrets) throw unavailable(KIND, "gave an invalid answer");
      return refs.map((ref): ResolvedSecret => {
        const entry = record(Object.hasOwn(secrets, ref.key) ? secrets[ref.key] : undefined);
        const value = entry?.computed ?? entry?.raw;
        if (typeof value !== "string") throw notFound(KIND, ref.key);
        return { ref, value };
      });
    },
    // Names only: the check never reads a value.
    test: () =>
      tested(async () => {
        const answer = await call(`${api}/v3/configs/config/secrets/names`, { headers });
        checkStatus(KIND, answer, "token check");
      }),
  };
}
