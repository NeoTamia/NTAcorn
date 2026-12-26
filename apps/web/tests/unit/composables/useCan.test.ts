import { mountSuspended } from "@nuxt/test-utils/runtime";
import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { defineComponent, h } from "vue";
import type { AuthzTarget, Capability } from "@neotamia/ntacorn-contracts";
import { createFakeFetch, ids, problem, type FakeRoute } from "../../fixtures/api";

const ORGANIZATION = {
  id: "01a2b215-7ace-76d3-b636-8be52971e8f7",
  slug: "default",
  name: "Default",
  createdAt: "2026-12-26T10:00:00.000Z",
  updatedAt: "2026-12-26T10:00:00.000Z",
};
const me = (principal: object): FakeRoute => ({ body: { principal, organization: ORGANIZATION } });
const previewDeployer = {
  subject: "0194f5a0-0000-7000-8000-0000000000b4",
  kind: "user",
  scopes: ["*"],
  userId: "0194f5a0-0000-7000-8000-0000000000b4",
  roles: ["member"],
  projectRoles: [{ projectId: ids.project, role: "deployer", conditions: { environmentKinds: ["preview"] } }],
};
const resourceIn = (kind: "permanent" | "preview"): AuthzTarget => ({
  type: "Resource",
  project: { id: ids.project },
  environment: { kind },
});

const realFetch = globalThis.fetch;
function serve(route: FakeRoute) {
  vi.stubGlobal("fetch", createFakeFetch({ "GET /users/me": route }, realFetch).fetch);
}

/** Mounts a component that shows each check, and returns its text once /users/me answered. */
async function checks(list: [Capability, AuthzTarget][]): Promise<string> {
  const Probe = defineComponent({
    setup() {
      const results = list.map(([action, subject]) => useCan(action, subject));
      return () => h("p", results.map(result => (result.value ? "yes" : "no")).join(" "));
    },
  });
  const wrapper = await mountSuspended(Probe);
  await flushPromises();
  await new Promise(resolve => setTimeout(resolve, 20));
  return wrapper.text();
}

beforeEach(() => {
  clearNuxtData();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useCan", () => {
  test("the administrator token may do everything", async () => {
    serve(me({ subject: "admin", kind: "admin", scopes: ["*"] }));
    expect(
      await checks([
        ["manageServers", "Server"],
        ["deploy", resourceIn("permanent")],
      ])
    ).toBe("yes yes");
  });

  test("a deployer limited to previews deploys previews, not production", async () => {
    serve(me(previewDeployer));
    expect(
      await checks([
        ["deploy", resourceIn("preview")],
        ["deploy", resourceIn("permanent")],
        ["read", resourceIn("permanent")],
        ["manageServers", "Server"],
      ])
    ).toBe("yes no yes no");
  });

  test("nothing is allowed when the API does not tell who signed in", async () => {
    serve(problem(401, "UNAUTHENTICATED", "Authentication required"));
    expect(await checks([["read", "Project"]])).toBe("no");
  });
});
