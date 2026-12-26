// The outside world of the M5 acceptance (tests/m5/run.ts), all on the machine's loopback at the
// ports reserved to lot AF (spec M5 3.4), each relayed on the Compose network's gateway at the same
// port so that the installed API reaches it by name (tests/m5/instance.override.yaml):
//
//   Vault (dev mode, startVault)                 vault.m5.test:18762
//   fake Infisical                               infisical.m5.test:18763
//   fake Loki                                    loki.m5.test:18764
//   fake Apprise (apprise-api)                   apprise.m5.test:18765
//   fake Pushover                                pushover.m5.test:18766
//   S3 server (startMinio, Adobe S3Mock)         s3.m5.test:18767
//   fake GitHub (the M3 driver)                  github.m5.test:18768
//   fake OTLP collector                          otlp.m5.test:18769
//
// Vault and the S3 server are containers of the machine's engine on its default bridge (no network
// of their own), removed by `stop`. The fakes are those of packages/test-utils, unchanged; the fake
// GitHub announces its own origin, so it goes through the rewriting proxy of the M4 acceptance.
import { startMinio, type MinioServer } from "../../packages/test-utils/src/minio/index";
import {
  createFakeApprise,
  createFakeInfisical,
  createFakeLoki,
  createFakeOtlp,
  createFakePushover,
  type FakeApprise,
  type FakeInfisical,
  type FakeLoki,
  type FakeOtlp,
  type FakePushover,
} from "../../packages/test-utils/src/services/index";
import { startVault, type VaultServer } from "../../packages/test-utils/src/vault/index";
import { publish, type PublishedFake } from "../m4/fakes";
import { startGitHub, type GitHubDriver } from "../poc/m3/github";
import { relay, type Relay } from "./relay";

export interface Ports {
  vault: number;
  infisical: number;
  loki: number;
  apprise: number;
  pushover: number;
  s3: number;
  github: number;
  otlp: number;
}

export const DEFAULT_PORTS: Ports = {
  vault: 18762,
  infisical: 18763,
  loki: 18764,
  apprise: 18765,
  pushover: 18766,
  s3: 18767,
  github: 18768,
  otlp: 18769,
};

/** The name the API container resolves to the gateway, per service. */
export const hostOf = (service: keyof Ports): string => `${service}.m5.test`;
/** What the installed API is configured with for a service. */
export const urlOf = (service: keyof Ports, ports: Ports): string => `http://${hostOf(service)}:${ports[service]}`;

export const INFISICAL_CLIENT_ID = "ntacorn-m5";
export const PUSHOVER_USER = "m5-user-key";
export const APPRISE_KEY = "acorn";
export const BACKUP_BUCKET = "ntacorn-m5-backups";

export interface Services {
  readonly ports: Ports;
  readonly vault: VaultServer;
  readonly s3: MinioServer;
  readonly infisical: FakeInfisical;
  readonly infisicalClientSecret: string;
  readonly loki: FakeLoki;
  readonly otlp: FakeOtlp;
  readonly apprise: FakeApprise;
  readonly pushover: FakePushover;
  readonly pushoverToken: string;
  readonly github: GitHubDriver;
  /** Every credential the run hands NTAcorn: masked in the logs the run writes. */
  secrets(): string[];
  stop(): Promise<void>;
}

const random = (bytes = 18) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");

export async function startServices(input: {
  ports: Ports;
  gateway: string;
  /** Where the fake GitHub keeps its repositories: the run's directory, mounted in the host. */
  gitDir: string;
}): Promise<Services> {
  const { ports, gateway } = input;
  const stoppers: (() => Promise<void> | void)[] = [];
  const stop = async () => {
    for (const stopper of stoppers.toReversed()) {
      // One after the other, best effort: a removal failing never keeps the next one.
      // oxlint-disable-next-line no-await-in-loop
      await Promise.resolve(stopper()).catch(() => undefined);
    }
  };
  try {
    const infisicalClientSecret = random();
    const pushoverToken = random(15);
    const vault = await startVault({ port: ports.vault, name: "ntacorn-m5-vault" });
    stoppers.push(() => vault.stop());
    const s3 = await startMinio({ port: ports.s3, name: "ntacorn-m5-s3", buckets: [BACKUP_BUCKET] });
    stoppers.push(() => s3.stop());
    const infisical = createFakeInfisical({
      port: ports.infisical,
      clientId: INFISICAL_CLIENT_ID,
      clientSecret: infisicalClientSecret,
    });
    const loki = createFakeLoki({ port: ports.loki });
    const otlp = createFakeOtlp({ port: ports.otlp });
    const apprise = createFakeApprise({ port: ports.apprise, keys: [APPRISE_KEY] });
    const pushover = createFakePushover({ port: ports.pushover, token: pushoverToken, user: PUSHOVER_USER });
    for (const fake of [infisical, loki, otlp, apprise, pushover]) stoppers.push(() => fake.stop());

    // The fake GitHub creates its repositories under TMPDIR.
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = input.gitDir;
    const github = await startGitHub(0).finally(() => {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    });
    stoppers.push(() => github.stop());
    const githubProxy: PublishedFake = publish({
      upstream: github.fake.url,
      publicOrigin: urlOf("github", ports),
      addresses: ["127.0.0.1", gateway],
      port: ports.github,
    });
    stoppers.push(() => githubProxy.stop());

    const relays: Relay[] = (["vault", "infisical", "loki", "otlp", "apprise", "pushover", "s3"] as const).map(
      service => relay({ hostname: gateway, port: ports[service] }, { hostname: "127.0.0.1", port: ports[service] })
    );
    for (const item of relays) stoppers.push(() => item.stop());

    return {
      ports,
      vault,
      s3,
      infisical,
      infisicalClientSecret,
      loki,
      otlp,
      apprise,
      pushover,
      pushoverToken,
      github,
      secrets: () => [vault.rootToken, infisicalClientSecret, pushoverToken, s3.secretAccessKey, ...github.secrets()],
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
