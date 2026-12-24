import { describe, expect, test, vi } from "vitest";
import { mountSuspended } from "@nuxt/test-utils/runtime";
import TodoWorkspace from "~/components/todos/TodoWorkspace.vue";

// The Eden client calls the global fetch; answer the todo list with an empty array.
vi.stubGlobal(
  "fetch",
  vi.fn(async () => Response.json([]))
);

describe("Todo workspace", () => {
  test("shows the empty state", async () => {
    const wrapper = await mountSuspended(TodoWorkspace);
    expect(wrapper.text()).toContain("Nothing waiting on you.");
    expect(wrapper.get("label").attributes("for")).toBe("todo-title");
    expect(fetch).toHaveBeenCalledWith("http://localhost:8080/api/v1/todos", expect.anything());
  });
});
