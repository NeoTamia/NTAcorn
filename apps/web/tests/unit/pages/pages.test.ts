import { mountSuspended } from "@nuxt/test-utils/runtime";
import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import LoginPage from "~/pages/auth/login.vue";
import ProjectsPage from "~/pages/index.vue";
import ResourcePage from "~/pages/resources/[resourceId].vue";
import DeploymentPage from "~/pages/deployments/[deploymentId].vue";
import GitPage from "~/pages/git/index.vue";
import ProjectPage from "~/pages/projects/[projectId].vue";
import { createFakeFetch, fakeRoutes, ids, problem, type FakeRoute } from "../../fixtures/api";

const TOKEN = "t".repeat(40);
const realFetch = globalThis.fetch;

function serve(overrides: Record<string, FakeRoute> = {}) {
  const fake = createFakeFetch({ ...fakeRoutes(), ...overrides }, realFetch);
  vi.stubGlobal("fetch", fake.fetch);
  return fake;
}

// Lets the API calls, their JSON parsing and the re-render that follows complete.
async function settle() {
  await flushPromises();
  await new Promise(resolve => setTimeout(resolve, 20));
  await flushPromises();
}

beforeEach(() => {
  useToken().setToken(TOKEN);
  clearNuxtData();
});

afterEach(() => {
  vi.unstubAllGlobals();
  useToken().clearToken();
});

describe("projects page", () => {
  test("lists projects with the stored token", async () => {
    const fake = serve();
    const wrapper = await mountSuspended(ProjectsPage);
    await settle();
    expect(wrapper.text()).toContain("Shop");
    expect(wrapper.text()).toContain("1 project");
    expect(wrapper.find(`a[href="/projects/${ids.project}"]`).exists()).toBe(true);
    expect(fake.calls[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  test("teaches the CLI when there is no project", async () => {
    serve({ "GET /projects": { body: { items: [] } } });
    const wrapper = await mountSuspended(ProjectsPage);
    await settle();
    expect(wrapper.text()).toContain("No projects yet");
    expect(wrapper.text()).toContain("acorn project create <slug>");
  });

  test("explains endpoints the API does not serve yet", async () => {
    serve({ "GET /projects": problem(501, "NOT_IMPLEMENTED", "Not implemented yet") });
    const wrapper = await mountSuspended(ProjectsPage);
    await settle();
    expect(wrapper.get('[role="alert"]').text()).toContain("Not implemented yet");
    expect(wrapper.text()).toContain("NOT_IMPLEMENTED");
  });

  test("drops a rejected token", async () => {
    serve({ "GET /projects": problem(401, "UNAUTHORIZED", "Authentication required") });
    await mountSuspended(ProjectsPage);
    await settle();
    expect(useToken().token.value).toBeNull();
    expect(sessionStorage.getItem("ntacorn:admin-token")).toBeNull();
  });
});

describe("login page", () => {
  // These fakes serve no GET /auth-config (an API before lot U): the token form is the only one.
  test("refuses a token that is too short without calling the API", async () => {
    useToken().clearToken();
    const fake = serve();
    const wrapper = await mountSuspended(LoginPage);
    await settle();
    await wrapper.get("#token").setValue("short");
    await wrapper.get("#token-form").trigger("submit");
    await settle();
    expect(wrapper.get('[role="alert"]').text()).toContain("at least 32 characters");
    expect(fake.calls.filter(call => call.url.endsWith("/projects"))).toHaveLength(0);
  });

  test("stores a token the API accepts, even before the routes are implemented", async () => {
    useToken().clearToken();
    serve({ "GET /projects": problem(501, "NOT_IMPLEMENTED", "Not implemented yet") });
    const wrapper = await mountSuspended(LoginPage);
    await settle();
    await wrapper.get("#token").setValue(`  ${TOKEN}  `);
    await wrapper.get("#token-form").trigger("submit");
    await settle();
    expect(useToken().token.value).toBe(TOKEN);
    expect(sessionStorage.getItem("ntacorn:admin-token")).toBe(TOKEN);
  });

  test("keeps a rejected token out of storage", async () => {
    useToken().clearToken();
    serve({ "GET /projects": problem(401, "UNAUTHORIZED", "Authentication required") });
    const wrapper = await mountSuspended(LoginPage);
    await settle();
    await wrapper.get("#token").setValue(TOKEN);
    await wrapper.get("#token-form").trigger("submit");
    await settle();
    expect(wrapper.get('[role="alert"]').text()).toContain("rejected this token");
    expect(useToken().token.value).toBeNull();
  });
});

describe("resource page", () => {
  test("shows the resource and its deployments, newest first", async () => {
    serve();
    const wrapper = await mountSuspended(ResourcePage, { route: `/resources/${ids.web}` });
    await settle();
    expect(wrapper.get("h1").text()).toBe("Web");
    const revisions = wrapper.findAll('a[href^="/deployments/"]').map(link => link.text());
    expect(revisions[0]).toContain("rev 3");
    expect(revisions[2]).toContain("rev 1");
    expect(wrapper.text()).toContain("HEALTHCHECK_FAILED");
  });

  test("shows provenance badges in the configuration tab", async () => {
    serve();
    const wrapper = await mountSuspended(ResourcePage, { route: `/resources/${ids.web}?tab=configuration` });
    await settle();
    expect(wrapper.text()).toContain("Changes pending");
    expect(wrapper.text()).toContain("/resource/exposure/http/port");
    expect(wrapper.find('[title="paas.yaml, at /services/web/port"]').exists()).toBe(true);
    expect(wrapper.find('[title="Inherited from the project"]').exists()).toBe(true);
  });

  test("lists domains with their certificate status", async () => {
    serve();
    const wrapper = await mountSuspended(ResourcePage, { route: `/resources/${ids.web}?tab=domains` });
    await settle();
    expect(wrapper.text()).toContain("shop.example.com");
    expect(wrapper.text()).toContain("pending");
    expect(wrapper.text()).toContain("valid");
  });
});

describe("deployment page", () => {
  test("shows the timeline and the build log", async () => {
    serve();
    const wrapper = await mountSuspended(DeploymentPage, { route: `/deployments/${ids.deployment3}` });
    await settle();
    expect(wrapper.get("h1").text()).toBe("Revision 3");
    expect(wrapper.text()).toContain("Container acorn-shop-production-web started");
    expect(wrapper.get('[role="log"]').text()).toContain("Pulling traefik/whoami:v1.10");
  });

  test("shows why a deployment failed", async () => {
    serve();
    const wrapper = await mountSuspended(DeploymentPage, { route: `/deployments/${ids.deployment2}` });
    await settle();
    expect(wrapper.get('[role="alert"]').text()).toContain("did not become healthy");
    expect(wrapper.text()).toContain("at step verify");
  });
});

describe("git views", () => {
  test("the git page shows the App and its installations, never a secret", async () => {
    serve();
    const wrapper = await mountSuspended(GitPage);
    await settle();
    expect(wrapper.text()).toContain("ntacorn-shop");
    expect(wrapper.text()).toContain("4242");
    expect(wrapper.text()).toContain("neotamia/shop");
    expect(wrapper.text()).toContain("2 accounts, 2 repositories");
    expect(wrapper.text()).toContain("suspended");
    expect(wrapper.html()).not.toContain("Iv1.0123456789abcdef");
  });

  test("the git page teaches the setup command when no App exists", async () => {
    const missing = problem(409, "GIT_APP_NOT_CONFIGURED", "No Git App is configured");
    serve({ "GET /git/github/app": missing, "GET /git/installations": missing });
    const wrapper = await mountSuspended(GitPage);
    await settle();
    expect(wrapper.text()).toContain("No GitHub App yet");
    expect(wrapper.text()).toContain("acorn git app setup");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Installations");
  });

  test("the resource page shows the linked repository and the triggers", async () => {
    serve();
    const wrapper = await mountSuspended(ResourcePage, { route: `/resources/${ids.api}?tab=git` });
    await settle();
    expect(wrapper.get('a[href="https://github.com/neotamia/shop/tree/main/api"]').text()).toContain("neotamia/shop");
    const triggers = wrapper
      .get('[aria-label="Triggers"]')
      .findAll("li")
      .map(item => item.text());
    expect(triggers[0]).toContain("main");
    expect(triggers[0]).toContain("waits for the CI");
    expect(triggers[1]).toContain("v*");
    expect(triggers[1]).toContain("disabled");
  });

  test("an unlinked resource teaches the link command", async () => {
    serve();
    const wrapper = await mountSuspended(ResourcePage, { route: `/resources/${ids.web}?tab=git` });
    await settle();
    expect(wrapper.text()).toContain("Not linked to a repository");
    expect(wrapper.text()).toContain("acorn resource link web <owner/repo>");
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  });

  test("the project page shows the preview policy and the previews", async () => {
    serve();
    const wrapper = await mountSuspended(ProjectPage, { route: `/projects/${ids.project}` });
    await settle();
    const policy = wrapper.get('[aria-label="Preview policy"]').text();
    expect(policy).toContain("Enabled");
    expect(policy).toContain("Production");
    expect(policy).toContain("7 days idle");
    expect(policy).toContain("user preview");
    const rows = wrapper.get('[aria-label="Previews"]').findAll("li");
    expect(rows[0]?.text()).toContain("PR #15");
    expect(rows[0]?.text()).toContain("awaiting_approval");
    expect(rows[0]?.text()).toContain("acorn preview approve 15");
    expect(rows[1]?.text()).toContain("api-pr-12-shop.preview.example.com");
    expect(rows[1]?.find("time").attributes("datetime")).toBe("2027-01-01T09:00:00.000Z");
  });
});
