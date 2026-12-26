import { mountSuspended } from "@nuxt/test-utils/runtime";
import { flushPromises } from "@vue/test-utils";
import type { PrincipalProjectRole } from "@neotamia/ntacorn-contracts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import CommandPalette from "~/components/palette/CommandPalette.vue";
import OneTimeSecret from "~/components/ops/OneTimeSecret.vue";
import ProjectRolesEditor from "~/components/ops/ProjectRolesEditor.vue";
import { createFakeFetch, fakeRoutes, ids, project } from "../../fixtures/api";

const TOKEN = "t".repeat(40);
const realFetch = globalThis.fetch;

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
  document.body.innerHTML = "";
});

describe("one-time secret", () => {
  test("shows the value once with a copy button", async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const wrapper = await mountSuspended(OneTimeSecret, { props: { label: "API token", value: "acorn_pat_x" } });
    expect(wrapper.get('[data-testid="one-time-secret"]').text()).toBe("acorn_pat_x");
    expect(wrapper.text()).toContain("Shown once");
    await wrapper.get('button[aria-label="Copy api token"]').trigger("click");
    await settle();
    expect(writeText).toHaveBeenCalledWith("acorn_pat_x");
    expect(wrapper.text()).toContain("Copied");
  });

  test("tells how to copy when the browser refuses the clipboard", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: async () => Promise.reject(new Error("no")) } });
    const wrapper = await mountSuspended(OneTimeSecret, { props: { label: "Join command", value: "cmd" } });
    await wrapper.get("button").trigger("click");
    await settle();
    expect(wrapper.text()).toContain("select the text and copy it by hand");
  });
});

describe("project roles editor", () => {
  test("adds a project, limits it to previews, and keeps other conditions", async () => {
    let roles: PrincipalProjectRole[] = [];
    const wrapper = await mountSuspended(ProjectRolesEditor, {
      props: {
        projects: [project],
        idPrefix: "test",
        modelValue: roles,
        "onUpdate:modelValue": (value: PrincipalProjectRole[]) => {
          roles = value;
          void wrapper.setProps({ modelValue: value });
        },
      },
    });
    await wrapper.get("button").trigger("click");
    expect(roles).toEqual([{ projectId: ids.project, role: "viewer" }]);
    await wrapper.get('input[type="checkbox"]').setValue(true);
    expect(roles).toEqual([{ projectId: ids.project, role: "viewer", conditions: { environmentKinds: ["preview"] } }]);
    await wrapper.get('input[type="checkbox"]').setValue(false);
    expect(roles).toEqual([{ projectId: ids.project, role: "viewer" }]);
    // Every project has a role: nothing more to add.
    const add = wrapper.findAll("button").find(button => button.text().includes("Add a project"));
    expect(add?.attributes("disabled")).toBeDefined();
  });
});

describe("command palette", () => {
  function serve() {
    const routes = {
      ...fakeRoutes(),
      "GET /users/me": {
        body: {
          principal: { subject: "admin", kind: "admin", scopes: ["*"] },
          organization: {
            id: "01a2b215-7ace-76d3-b636-8be52971e8f7",
            slug: "default",
            name: "Default",
            createdAt: "2026-12-20T09:00:00.000Z",
            updatedAt: "2026-12-20T09:00:00.000Z",
          },
        },
      },
    };
    vi.stubGlobal("fetch", createFakeFetch(routes, realFetch).fetch);
  }
  const press = (key: string, init: KeyboardEventInit = {}) =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));

  test("opens with Ctrl+K, finds a resource and goes there with Enter", async () => {
    serve();
    const navigate = vi.fn();
    const wrapper = await mountSuspended(CommandPalette);
    press("k", { ctrlKey: true });
    await settle();
    const input = document.querySelector<HTMLInputElement>('[role="combobox"]');
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    expect(document.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Commands");

    input!.value = "orders";
    input!.dispatchEvent(new Event("input"));
    await settle();
    const first = document.querySelector('[role="option"]');
    expect(first?.textContent).toContain("Orders API");
    expect(first?.getAttribute("aria-selected")).toBe("true");
    expect(input!.getAttribute("aria-activedescendant")).toBe(first?.id);

    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await settle();
    const options = [...document.querySelectorAll('[role="option"]')];
    expect(options.findIndex(option => option.getAttribute("aria-selected") === "true")).toBe(1);

    const router = useRouter();
    const push = vi.spyOn(router, "push").mockImplementation(async () => navigate());
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(push).toHaveBeenCalledWith(`/resources/${ids.api}`);
    wrapper.unmount();
  });

  test("asks a second Enter before deploying", async () => {
    serve();
    const wrapper = await mountSuspended(CommandPalette);
    useState("palette:open").value = true;
    await settle();
    const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
    input.value = "deploy web";
    input.dispatchEvent(new Event("input"));
    await settle();
    expect(document.querySelector('[role="option"]')?.textContent).toContain("Deploy Web");
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("Deploy Web in Shop / Production?");
    wrapper.unmount();
  });
});
