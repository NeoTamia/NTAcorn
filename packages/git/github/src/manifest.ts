import {
  AcornError,
  GITHUB_APP_EVENTS,
  GITHUB_APP_PERMISSIONS,
  type GitHubAppManifest,
} from "@neotamia/ntacorn-contracts";
import { GITHUB_API_URL, GITHUB_API_VERSION, GITHUB_MEDIA_TYPE, GITHUB_WEB_URL, type GitHubEndpoints } from "./client";

// Manifest flow (https://docs.github.com/apps/sharing-github-apps/registering-a-github-app-from-a-manifest):
// the browser posts the manifest to GitHub, GitHub redirects to the callback with a code, and the
// code converts once, within an hour, into the App and its secrets.

/** Paths below ACORN_PUBLIC_URL served by the API (routes of spec M3 4). */
export const WEBHOOK_PATH = "/api/v1/webhooks/github";
export const MANIFEST_CALLBACK_PATH = "/api/v1/git/github/app/callback";

export interface AppManifestInput {
  /** App name on GitHub (34 characters at most, unique there). */
  name: string;
  /** ACORN_PUBLIC_URL: the webhook and the callback hang below `<publicUrl>/api/v1`. */
  publicUrl: string;
}

function httpUrl(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AcornError("VALIDATION_ERROR", `${what} is not a URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new AcornError("VALIDATION_ERROR", `${what} must use http or https`);
  if (url.username || url.password || url.search || url.hash)
    throw new AcornError("VALIDATION_ERROR", `${what} cannot hold credentials, a query or a fragment`);
  return url;
}

/**
 * Manifest with GITHUB_APP_PERMISSIONS and GITHUB_APP_EVENTS (spec M3 4): a private App whose
 * webhook is `<publicUrl>/api/v1/webhooks/github` and whose redirect is the manifest callback.
 */
export function buildAppManifest(input: AppManifestInput): GitHubAppManifest {
  const name = input.name.trim();
  if (name.length === 0 || name.length > 34)
    throw new AcornError("VALIDATION_ERROR", "A GitHub App name holds 1 to 34 characters");
  const publicUrl = httpUrl(input.publicUrl, "The public URL").toString().replace(/\/+$/, "");
  return {
    name,
    url: publicUrl,
    hook_attributes: { url: `${publicUrl}${WEBHOOK_PATH}`, active: true },
    redirect_url: `${publicUrl}${MANIFEST_CALLBACK_PATH}`,
    description: `Deployments of the NTAcorn instance ${new URL(publicUrl).host}`,
    public: false,
    default_permissions: { ...GITHUB_APP_PERMISSIONS },
    default_events: [...GITHUB_APP_EVENTS],
  };
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,98}[A-Za-z0-9])?$/;

/**
 * `<webUrl>/settings/apps/new?state=` or `<webUrl>/organizations/<org>/settings/apps/new?state=`:
 * where the browser POSTs the manifest as the `manifest` form field.
 */
export function manifestCreationUrl(
  input: GitHubEndpoints & { organization?: string | undefined; state: string }
): string {
  const webUrl = httpUrl(input.webUrl ?? GITHUB_WEB_URL, "The GitHub web URL")
    .toString()
    .replace(/\/+$/, "");
  if (input.organization !== undefined && !LOGIN.test(input.organization))
    throw new AcornError("VALIDATION_ERROR", "The organization is not a GitHub login");
  const path = input.organization ? `/organizations/${input.organization}/settings/apps/new` : "/settings/apps/new";
  const url = new URL(`${webUrl}${path}`);
  url.searchParams.set("state", input.state);
  return url.toString();
}

/** What `POST /app-manifests/{code}/conversions` returns, secrets in clear. */
export interface GitHubAppConversion {
  appId: number;
  slug: string;
  htmlUrl: string;
  clientId: string;
  ownerLogin?: string | undefined;
  privateKeyPem: string;
  webhookSecret: string;
  clientSecret: string;
}

const CODE = /^[A-Za-z0-9_-]{1,256}$/;
const field = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * Exchanges the code of the manifest flow (single use, one hour). Not retried: a lost answer to a
 * conversion GitHub did perform would make the retry fail anyway. An unknown, used or expired code
 * is a VALIDATION_ERROR; the code itself is never part of an error.
 */
export async function convertManifestCode(
  input: GitHubEndpoints & { code: string; fetch?: typeof fetch | undefined }
): Promise<GitHubAppConversion> {
  if (!CODE.test(input.code)) throw new AcornError("VALIDATION_ERROR", "The manifest code is malformed");
  const apiUrl = (input.apiUrl ?? GITHUB_API_URL).replace(/\/+$/, "");
  let response: Response;
  try {
    response = await (input.fetch ?? fetch)(`${apiUrl}/app-manifests/${input.code}/conversions`, {
      method: "POST",
      headers: { accept: GITHUB_MEDIA_TYPE, "x-github-api-version": GITHUB_API_VERSION, "user-agent": "NTAcorn" },
    });
  } catch {
    throw new AcornError("INTERNAL_ERROR", "GitHub could not be reached to convert the manifest code", {
      retryable: true,
    });
  }
  if (response.status === 404 || response.status === 422) {
    await response.body?.cancel();
    throw new AcornError("VALIDATION_ERROR", "The manifest code is unknown, expired or already used", {
      status: response.status,
    });
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new AcornError("INTERNAL_ERROR", `GitHub answered ${response.status} to the manifest conversion`, {
      status: response.status,
    });
  }
  let data: Record<string, unknown>;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new AcornError("INTERNAL_ERROR", "GitHub answered the manifest conversion with a body that is not JSON");
  }
  const appId = data.id;
  const slug = field(data.slug);
  const htmlUrl = field(data.html_url);
  const clientId = field(data.client_id);
  const privateKeyPem = field(data.pem);
  const webhookSecret = field(data.webhook_secret);
  const clientSecret = field(data.client_secret);
  const owner = data.owner as { login?: unknown } | null | undefined;
  if (
    typeof appId !== "number" ||
    !Number.isSafeInteger(appId) ||
    !slug ||
    !htmlUrl ||
    !clientId ||
    !privateKeyPem ||
    !webhookSecret ||
    !clientSecret
  )
    throw new AcornError("INTERNAL_ERROR", "The manifest conversion lacks a field of the App");
  const ownerLogin = field(owner?.login);
  return {
    appId,
    slug,
    htmlUrl,
    clientId,
    ...(ownerLogin ? { ownerLogin } : {}),
    privateKeyPem,
    webhookSecret,
    clientSecret,
  };
}
