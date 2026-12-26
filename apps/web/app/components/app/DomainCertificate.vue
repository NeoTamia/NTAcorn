<script setup lang="ts">
  import { LoaderCircle, Trash2, Upload } from "@lucide/vue";
  import type { Domain, ManualCertificate } from "@neotamia/ntacorn-contracts";

  // The manual TLS certificate of a domain (lot AE, M5-L): what is uploaded, a new upload (PEM
  // certificate, optional chain, private key) and its removal. The API checks the pair and the host
  // and never sends the key back; the field is cleared once uploaded.
  const props = defineProps<{ domain: Domain | undefined }>();
  const emit = defineEmits<{ changed: [] }>();
  const open = defineModel<boolean>("open", { default: false });

  const certificatePem = ref("");
  const chainPem = ref("");
  const keyPem = ref("");
  const current = ref<ManualCertificate>();
  const tried = ref(false);

  const load = useMutation((api, domainId: string) => api.api.v1.domains({ domainId }).certificate.get());
  const upload = useMutation((api, domainId: string) =>
    api.api.v1.domains({ domainId }).certificate.put({
      certificatePem: certificatePem.value,
      keyPem: keyPem.value,
      ...(chainPem.value.trim() ? { chainPem: chainPem.value } : {}),
    })
  );
  const remove = useMutation((api, domainId: string) => api.api.v1.domains({ domainId }).certificate.delete());

  watch(open, async isOpen => {
    if (!isOpen) return;
    certificatePem.value = "";
    chainPem.value = "";
    keyPem.value = "";
    tried.value = false;
    current.value = undefined;
    upload.reset();
    remove.reset();
    load.reset();
    if (props.domain?.manualCertificateId) current.value = await load.run(props.domain.id);
  });

  const missing = computed(() =>
    [
      certificatePem.value.includes("BEGIN CERTIFICATE") ? undefined : "the certificate",
      keyPem.value.includes("PRIVATE KEY") ? undefined : "the private key",
    ].filter(Boolean)
  );
  const usesManual = computed(() => props.domain?.tls === "manual");

  // Templates unwrap refs: the file inputs name the field they fill.
  const fields = { certificate: certificatePem, chain: chainPem, key: keyPem };
  async function readFile(event: Event, field: keyof typeof fields) {
    const file = (event.target as HTMLInputElement | null)?.files?.[0];
    if (file) fields[field].value = await file.text();
  }

  async function submit() {
    tried.value = true;
    if (!props.domain || missing.value.length > 0) return;
    const saved = await upload.run(props.domain.id);
    if (!saved) return;
    current.value = saved;
    certificatePem.value = "";
    chainPem.value = "";
    keyPem.value = "";
    tried.value = false;
    emit("changed");
  }

  async function confirmRemove() {
    if (!props.domain || !(await remove.run(props.domain.id))) return;
    current.value = undefined;
    emit("changed");
  }
</script>

<template>
  <UiDialog v-model:open="open">
    <UiDialogContent class="sm:max-w-2xl">
      <UiDialogHeader>
        <UiDialogTitle>Manual certificate of {{ domain?.host }}</UiDialogTitle>
        <UiDialogDescription>
          Caddy serves this certificate for the domain once its TLS strategy is "Manual certificate". A replacement is
          served at once; the first one needs a deployment.
        </UiDialogDescription>
      </UiDialogHeader>

      <div v-if="load.pending.value" class="flex items-center gap-2 text-sm text-slate-500">
        <LoaderCircle class="size-4 animate-spin" /> Loading the certificate
      </div>
      <AppProblem v-else-if="load.failure.value" :failure="load.failure.value" />
      <dl
        v-else-if="current"
        class="grid grid-cols-[8rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg border border-slate-200 px-4 py-3 text-sm"
        aria-label="Uploaded certificate"
      >
        <dt class="text-slate-500">Hosts</dt>
        <dd class="font-mono text-xs break-all">{{ current.hosts.join(", ") }}</dd>
        <dt class="text-slate-500">Issuer</dt>
        <dd class="break-all">{{ current.issuer || "-" }}</dd>
        <dt class="text-slate-500">Expires</dt>
        <dd><AppExpiry :value="current.notAfter" /> (<AppTime :value="current.notAfter" absolute />)</dd>
        <dt class="text-slate-500">SHA-256</dt>
        <dd class="font-mono text-xs break-all">{{ current.fingerprint }}</dd>
      </dl>
      <p v-else class="text-sm text-slate-600">No certificate is uploaded for this domain.</p>

      <UiAlert v-if="!usesManual" tone="info" title="Not served yet">
        The domain's TLS strategy is {{ domain?.tls ?? "inherited" }}. Edit the domain to choose "Manual certificate",
        then redeploy, to serve this certificate.
      </UiAlert>

      <form class="space-y-4" novalidate @submit.prevent="submit">
        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <UiLabel for="certificate-pem">Certificate (PEM, the chain may follow it)</UiLabel>
            <input
              type="file"
              accept=".pem,.crt,.cer"
              aria-label="Certificate file"
              class="max-w-48 text-xs"
              @change="readFile($event, 'certificate')"
            />
          </div>
          <UiTextarea
            id="certificate-pem"
            v-model="certificatePem"
            :rows="5"
            class="font-mono text-xs"
            placeholder="-----BEGIN CERTIFICATE-----"
          />
        </div>
        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <UiLabel for="chain-pem">Chain (optional)</UiLabel>
            <input
              type="file"
              accept=".pem,.crt,.cer"
              aria-label="Chain file"
              class="max-w-48 text-xs"
              @change="readFile($event, 'chain')"
            />
          </div>
          <UiTextarea
            id="chain-pem"
            v-model="chainPem"
            :rows="3"
            class="font-mono text-xs"
            placeholder="-----BEGIN CERTIFICATE-----"
          />
        </div>
        <div class="space-y-1.5">
          <div class="flex items-center justify-between gap-2">
            <UiLabel for="key-pem">Private key (PEM, not encrypted)</UiLabel>
            <input
              type="file"
              accept=".pem,.key"
              aria-label="Private key file"
              class="max-w-48 text-xs"
              @change="readFile($event, 'key')"
            />
          </div>
          <UiTextarea
            id="key-pem"
            v-model="keyPem"
            :rows="3"
            class="font-mono text-xs"
            placeholder="-----BEGIN PRIVATE KEY-----"
          />
          <p class="text-xs text-slate-500">Stored encrypted; NTAcorn never shows it again.</p>
        </div>
        <p v-if="tried && missing.length > 0" class="text-xs text-red-700">Paste {{ missing.join(" and ") }}.</p>
        <AppProblem v-if="upload.failure.value" :failure="upload.failure.value" />
        <AppProblem v-if="remove.failure.value" :failure="remove.failure.value" />
        <UiDialogFooter class="gap-2">
          <UiButton
            v-if="current"
            type="button"
            variant="outline"
            class="text-red-700 sm:mr-auto"
            :disabled="remove.pending.value"
            @click="confirmRemove"
          >
            <LoaderCircle v-if="remove.pending.value" class="animate-spin" /><Trash2 v-else /> Remove
          </UiButton>
          <UiButton type="button" variant="outline" @click="open = false">Close</UiButton>
          <UiButton type="submit" :disabled="upload.pending.value">
            <LoaderCircle v-if="upload.pending.value" class="animate-spin" /><Upload v-else />
            {{ current ? "Replace" : "Upload" }}
          </UiButton>
        </UiDialogFooter>
      </form>
    </UiDialogContent>
  </UiDialog>
</template>
