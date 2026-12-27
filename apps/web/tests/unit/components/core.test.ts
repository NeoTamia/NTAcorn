import { mountSuspended } from "@nuxt/test-utils/runtime";
import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import DeviceApproval from "~/pages/auth/device.vue";
import LoginPage from "~/pages/auth/login.vue";
import TwoFactorPage from "~/pages/auth/two-factor.vue";
import DomainList from "~/components/app/DomainList.vue";
import PendingChanges from "~/components/app/PendingChanges.vue";
import ResourceActions from "~/components/app/ResourceActions.vue";
import SourceBadge from "~/components/app/SourceBadge.vue";
import VariableList from "~/components/app/VariableList.vue";
import { subjectIn } from "~/lib/authz";
import { createFakeFetch, environments, fakeRoutes, ids, resources, type FakeRoute } from "../../fixtures/api";

// Components of the core UI (lot W) on the fake API routes, with the real useCan of lot V fed by
// GET /users/me: an owner sees the actions, a viewer of the project does not.

const ORGANIZATION = {
  id: "01a2b215-7ace-76d3-b636-8be52971e8f7",
  slug: "default",
  name: "Default",
  createdAt: "2026-12-26T10:00:00.000Z",
  updatedAt: "2026-12-26T10:00:00.000Z",
};
const OWNER = {
  subject: "owner",
  kind: "user",
  scopes: ["*"],
  userId: "0194f5a0-0000-7000-8000-0000000000a1",
  roles: ["owner"],
};
const VIEWER = {
  subject: "viewer",
  kind: "user",
  scopes: ["*"],
  userId: "0194f5a0-0000-7000-8000-0000000000a3",
  roles: ["member"],
  projectRoles: [{ projectId: ids.project, role: "viewer" }],
};
const me = (principal: object): FakeRoute => ({ body: { principal, organization: ORGANIZATION } });

const realFetch = globalThis.fetch;
function serve(principal: object, overrides: Record<string, FakeRoute> = {}) {
  const fake = createFakeFetch({ ...fakeRoutes(), "GET /users/me": me(principal), ...overrides }, realFetch);
  vi.stubGlobal("fetch", fake.fetch);
  return fake;
}

async function settle() {
  await flushPromises();
  await new Promise(resolve => setTimeout(resolve, 20));
  await flushPromises();
}

const web = resources[0]!;
const production = environments[1]!;

beforeEach(() => {
  clearNuxtData();
  useToken().clearToken();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resource actions", () => {
  test("an owner gets deploy, restart and stop, and deploying posts a manual deployment", async () => {
    const deployment = { id: ids.deployment3, revision: 4 };
    const fake = serve(OWNER, { [`POST /resources/${ids.web}/deployments`]: { status: 202, body: deployment } });
    const wrapper = await mountSuspended(ResourceActions, {
      props: { resource: web, subject: subjectIn("Resource", production, ids.web) },
    });
    await settle();
    const labels = wrapper.findAll("button").map(button => button.text());
    expect(labels).toEqual(["Stop", "Restart", "Deploy"]);
    await wrapper.findAll("button")[2]!.trigger("click");
    await settle();
    const post = fake.calls.find(call => call.method === "POST");
    expect(post?.url).toContain(`/resources/${ids.web}/deployments`);
    expect(await post?.json()).toEqual({ trigger: "manual" });
  });

  test("a viewer gets none of them", async () => {
    serve(VIEWER);
    const wrapper = await mountSuspended(ResourceActions, {
      props: { resource: web, subject: subjectIn("Resource", production, ids.web) },
    });
    await settle();
    expect(wrapper.findAll("button")).toHaveLength(0);
  });
});

describe("variable list", () => {
  test("never shows a secret, and keeps it unchanged when another variable is saved", async () => {
    const fake = serve(OWNER, { [`PUT /resources/${ids.web}/variables`]: { body: { items: [] } } });
    const wrapper = await mountSuspended(VariableList, {
      props: { resourceId: ids.web, subject: subjectIn("Variable", production), liveRevision: 4 },
    });
    await settle();
    expect(wrapper.text()).toContain("Secret, never shown");
    expect(wrapper.text()).toContain("2026-01-01");

    await wrapper.get("button").trigger("click");
    expect(wrapper.text()).toContain("Stored secret, kept as is");
    expect(wrapper.text()).toContain("Revision 4 is deploying");
    const logLevel = wrapper.findAll("input").find(input => (input.element as HTMLInputElement).value === "info");
    await logLevel!.setValue("debug");
    await wrapper.get("form").trigger("submit");
    await settle();

    const put = fake.calls.find(call => call.method === "PUT");
    expect(await put?.json()).toEqual({
      variables: [
        { key: "LOG_LEVEL", value: "debug", isSecret: false },
        { key: "RELEASE_DATE", value: "2026-01-01", isSecret: false },
        { key: "SESSION_SECRET", isSecret: true },
      ],
    });
    expect(wrapper.text()).toContain("Saved as a pending change");
    expect(wrapper.text()).toContain("Revision 4 keeps deploying");
  });

  test("a viewer cannot edit", async () => {
    serve(VIEWER);
    const wrapper = await mountSuspended(VariableList, {
      props: { resourceId: ids.web, subject: subjectIn("Variable", production) },
    });
    await settle();
    expect(wrapper.text()).toContain("LOG_LEVEL");
    expect(wrapper.find("button").exists()).toBe(false);
  });
});

describe("domains and pending changes", () => {
  test("domains show the primary one, the certificate issuer and expiry", async () => {
    serve(OWNER);
    const wrapper = await mountSuspended(DomainList, {
      props: { resourceId: ids.web, exposed: true, subject: subjectIn("Domain", production) },
    });
    await settle();
    expect(wrapper.text()).toContain("primary");
    expect(wrapper.text()).toContain("by Caddy Local Authority");
    expect(wrapper.text()).toContain("expires");
    expect(wrapper.text()).toContain("Add a domain");
  });

  test("the pending changes banner says the running revision is not affected", async () => {
    serve(OWNER);
    const wrapper = await mountSuspended(PendingChanges, { props: { resourceId: ids.web, liveRevision: 4 } });
    await settle();
    expect(wrapper.text()).toContain("Changes pending");
    expect(wrapper.text()).toContain("Revision 4, deploying now, keeps the configuration it started with");
  });

  test("provenance badges tell their four kinds apart", async () => {
    const titles = [];
    for (const source of [
      { kind: "file", path: "/services/web/port" },
      { kind: "ui" },
      { kind: "inherited", level: "project" },
      { kind: "default" },
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one mount per kind
      const wrapper = await mountSuspended(SourceBadge, { props: { source } });
      titles.push(wrapper.get("span").attributes("title"));
    }
    expect(titles).toEqual([
      "paas.yaml, at /services/web/port",
      "Set through the API at the resource level",
      "Inherited from the project",
      "Platform default",
    ]);
  });
});

describe("auth pages", () => {
  test("the login page offers the providers of GET /auth-config and explains an OAuth refusal", async () => {
    serve(OWNER, {
      "GET /auth-config": {
        body: {
          emailPassword: true,
          passkeys: false,
          registrationEnabled: false,
          requireTwoFactorForAdmins: false,
          bootstrapRequired: false,
          providers: [{ id: "ntauth", kind: "oidc", name: "NTAuth" }],
        },
      },
    });
    const wrapper = await mountSuspended(LoginPage, { route: "/auth/login?error=REGISTRATION_DISABLED" });
    await settle();
    expect(wrapper.find("#email").exists()).toBe(true);
    expect(wrapper.text()).toContain("Continue with NTAuth");
    expect(wrapper.text()).toContain("sign-up is closed");
    expect(wrapper.text()).toContain("Use an administrator token");
    expect(wrapper.find("#token").exists()).toBe(false);
  });

  test("the second factor page checks the code before calling the API", async () => {
    const fake = serve(OWNER);
    const wrapper = await mountSuspended(TwoFactorPage);
    await wrapper.get("#code").setValue("123");
    await wrapper.get("form").trigger("submit");
    await settle();
    expect(wrapper.get('[role="alert"]').text()).toContain("6 digits");
    expect(fake.calls.filter(call => call.url.includes("/auth/two-factor"))).toHaveLength(0);
  });

  test("the device page normalizes the code of acorn login", async () => {
    serve(OWNER);
    const wrapper = await mountSuspended(DeviceApproval, { route: "/auth/device" });
    await settle();
    await wrapper.get("#code").setValue("abcd efgh");
    expect((wrapper.get("#code").element as HTMLInputElement).value).toBe("ABCD-EFGH");
  });

  test("the device page makes the user type the code, names the client, and defaults to read and deploy (L1)", async () => {
    const createdAt = new Date(Date.now() - 120_000).toISOString();
    const fake = serve(OWNER, {
      "POST /tokens/device/inspect": {
        body: { clientName: "acorn on laptop", createdAt, expiresAt: new Date(Date.now() + 480_000).toISOString() },
      },
      "POST /tokens/device/approve": { status: 202, body: { accepted: true } },
    });
    // A code in the link is ignored: a phishing link cannot fill it in.
    const wrapper = await mountSuspended(DeviceApproval, { route: "/auth/device?code=ABCD-EFGH" });
    await settle();
    expect((wrapper.get("#code").element as HTMLInputElement).value).toBe("");
    expect(wrapper.find("#device-request").exists()).toBe(false);

    await wrapper.get("#code").setValue("abcdefgh");
    await wrapper.get("form").trigger("submit");
    await settle();
    const inspect = fake.calls.find(call => call.url.endsWith("/tokens/device/inspect"));
    expect(await inspect?.clone().json()).toEqual({ userCode: "ABCD-EFGH" });
    const shown = wrapper.get("#device-request").text();
    expect(shown).toContain("acorn on laptop");
    expect(shown).toContain("2 minutes ago");
    expect((wrapper.get("#token-name").element as HTMLInputElement).value).toBe("acorn on laptop");

    await wrapper.get("form").trigger("submit");
    await settle();
    const approve = fake.calls.find(call => call.url.endsWith("/tokens/device/approve"));
    expect(await approve?.clone().json()).toMatchObject({
      userCode: "ABCD-EFGH",
      approve: true,
      name: "acorn on laptop",
      scopes: ["read", "deploy"],
    });
  });
});
