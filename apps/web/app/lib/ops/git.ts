import type { GitAppManifestResult } from "@neotamia/ntacorn-contracts";

export const GIT_SECTIONS = [
  { to: "/git", label: "GitHub App" },
  { to: "/git/repositories", label: "Repository links" },
];

/**
 * Posts the manifest to GitHub as a form field, the only way GitHub accepts it (deviation 82). The
 * redirect comes back to this web app's callback page, which hands the code and the single-use
 * state to the API: the API's own callback answers JSON, not a page.
 */
export function submitManifest(result: GitAppManifestResult, redirectUrl: string): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = result.url;
  form.hidden = true;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = JSON.stringify({ ...result.manifest, redirect_url: redirectUrl });
  form.append(field);
  document.body.append(form);
  form.submit();
}
