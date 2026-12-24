import { describe, expect, test } from "vitest";
import { mountSuspended } from "@nuxt/test-utils/runtime";
import IndexPage from "~/pages/index.vue";

describe("Home page", () => {
  test("names the product", async () => {
    const wrapper = await mountSuspended(IndexPage);
    expect(wrapper.get("h1").text()).toBe("NTAcorn");
  });
});
