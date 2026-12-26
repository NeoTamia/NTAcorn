import { mountSuspended } from "@nuxt/test-utils/runtime";
import { flushPromises } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import DomainCertificate from "~/components/app/DomainCertificate.vue";
import DomainList from "~/components/app/DomainList.vue";
import { subjectIn } from "~/lib/authz";
import { createFakeFetch, domains, environments, fakeRoutes, ids, type FakeRoute } from "../../fixtures/api";

// The manual certificate of a domain in the UI (lot AE, M5-L): what is uploaded, a new upload, and
// the warning of a manual domain without a certificate.

const OWNER = {
  subject: "owner",
  kind: "user",
  scopes: ["*"],
  userId: "0194f5a0-0000-7000-8000-0000000000a1",
  roles: ["owner"],
};
const ORGANIZATION = {
  id: "01a2b215-7ace-76d3-b636-8be52971e8f7",
  slug: "default",
  name: "Default",
  createdAt: "2026-12-26T10:00:00.000Z",
  updatedAt: "2026-12-26T10:00:00.000Z",
};
const CERTIFICATE_ID = "0194f5a0-0000-7000-8000-0000000000c1";
const manualDomain = {
  ...domains[0]!,
  tls: "manual" as const,
  manualCertificateId: CERTIFICATE_ID,
};
const certificate = {
  id: CERTIFICATE_ID,
  domainId: manualDomain.id,
  hosts: ["shop.example.com"],
  subject: "CN=shop.example.com",
  issuer: "CN=Example CA, O=Example",
  notBefore: "2026-12-01T00:00:00.000Z",
  notAfter: "2027-03-01T00:00:00.000Z",
  fingerprint: "d".repeat(64),
  createdAt: "2026-12-26T10:00:00.000Z",
  updatedAt: "2026-12-26T10:00:00.000Z",
};

const realFetch = globalThis.fetch;
function serve(overrides: Record<string, FakeRoute> = {}) {
  const fake = createFakeFetch(
    {
      ...fakeRoutes(),
      "GET /users/me": { body: { principal: OWNER, organization: ORGANIZATION } },
      ...overrides,
    },
    realFetch
  );
  vi.stubGlobal("fetch", fake.fetch);
  return fake;
}

function fill(id: string, value: string) {
  const field = document.getElementById(id) as HTMLTextAreaElement;
  field.value = value;
  field.dispatchEvent(new Event("input"));
}

async function settle() {
  await flushPromises();
  await new Promise(resolve => setTimeout(resolve, 20));
  await flushPromises();
}

beforeEach(() => {
  clearNuxtData();
  useToken().clearToken();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("manual certificates", () => {
  test("the dialog shows the uploaded certificate and uploads a replacement", async () => {
    const path = `/domains/${manualDomain.id}/certificate`;
    const fake = serve({
      [`GET ${path}`]: { body: certificate },
      [`PUT ${path}`]: { body: { ...certificate, fingerprint: "e".repeat(64) } },
    });
    const wrapper = await mountSuspended(DomainCertificate, { props: { domain: manualDomain, open: false } });
    await wrapper.setProps({ open: true });
    await settle();
    const body = document.body.textContent ?? "";
    expect(body).toContain("CN=Example CA, O=Example");
    expect(body).toContain("d".repeat(64));

    fill("certificate-pem", "-----BEGIN CERTIFICATE-----\nleaf\n-----END CERTIFICATE-----\n");
    fill("key-pem", "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n");
    const form = document.querySelector("form") as HTMLFormElement;
    form.dispatchEvent(new Event("submit"));
    await settle();
    const put = fake.calls.find(call => call.method === "PUT");
    expect(put?.url).toContain(path);
    expect(await put?.json()).toEqual({
      certificatePem: "-----BEGIN CERTIFICATE-----\nleaf\n-----END CERTIFICATE-----\n",
      keyPem: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n",
    });
    expect(document.body.textContent).toContain("e".repeat(64));
    wrapper.unmount();
  });

  test("a manual domain without a certificate is flagged in the list", async () => {
    const { manualCertificateId: _omitted, ...withoutCertificate } = manualDomain;
    serve({ [`GET /resources/${ids.web}/domains`]: { body: { items: [withoutCertificate] } } });
    const wrapper = await mountSuspended(DomainList, {
      props: { resourceId: ids.web, exposed: true, subject: subjectIn("Domain", environments[1]!) },
    });
    await settle();
    expect(wrapper.text()).toContain("Manual TLS without an uploaded certificate");
  });
});
