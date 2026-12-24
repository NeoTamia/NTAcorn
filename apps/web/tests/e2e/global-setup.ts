import { createTestDatabase } from "@neotamia/ntacorn-database/test-support";

export default async function globalSetup() {
  const database = await createTestDatabase();
  await database.client.end();
}
