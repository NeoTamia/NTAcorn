// Typed subset of the Compose Specification emitted by NTAcorn. Posed by the socle, owned by lot A:
// announce any change to lot B, which applies these files.

export interface ComposeFile {
  name: string;
  services: Record<string, ComposeService>;
  /** Always external: networks are created by the runtime. */
  networks: Record<string, { external: true; name: string }>;
  /** Always external: volumes are created by the runtime and survive redeployments. */
  volumes?: Record<string, { external: true; name: string }>;
}

export interface ComposeService {
  image: string;
  command?: string[];
  environment?: Record<string, string>;
  /** Internal ports only (`expose`), never `ports:` in M1 (I11). */
  expose?: string[];
  networks: Record<string, { aliases?: string[] }>;
  volumes?: { type: "volume"; source: string; target: string }[];
  healthcheck?: {
    test: string[];
    interval?: string;
    timeout?: string;
    start_period?: string;
    retries?: number;
  };
  deploy?: { resources?: { limits?: { cpus?: string; memory?: string } } };
  restart?: "no" | "always" | "unless-stopped" | "on-failure";
  labels: Record<string, string>;
}
