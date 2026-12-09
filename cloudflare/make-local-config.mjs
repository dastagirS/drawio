import { readFile, writeFile } from 'node:fs/promises';

const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const DATABASE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const hostname = process.env.DEPLOY_HOSTNAME ?? '';
const databaseId = process.env.D1_DATABASE_ID ?? '';
const configPath = process.env.CONFIG_PATH ?? 'wrangler.jsonc';
const outputPath = process.env.OUTPUT_PATH ?? 'wrangler.local.jsonc';

if (!HOSTNAME_PATTERN.test(hostname) || !hostname.includes('.')) {
  throw new Error(`DEPLOY_HOSTNAME must be a hostname such as draw.example.com, got "${hostname}"`);
}

if (databaseId.length > 0 && !DATABASE_ID_PATTERN.test(databaseId)) {
  throw new Error(`D1_DATABASE_ID must be a database uuid, got "${databaseId}"`);
}

const config = JSON.parse(await readFile(configPath, 'utf8'));
const database = config.d1_databases?.[0];

if (database === undefined) {
  throw new Error(`${configPath} has no d1_databases entry to configure`);
}

config.workers_dev = false;
config.preview_urls = false;
config.routes = [{ pattern: hostname, custom_domain: true }];

if (databaseId.length > 0) {
  database.database_id = databaseId;
}

await writeFile(outputPath, `${JSON.stringify(config, null, 2)}\n`);

console.log(
  `wrote ${outputPath}: worker "${config.name}", route configured, ` +
    `database ${databaseId.length > 0 ? 'id set' : 'provisioned on first deploy'}`,
);
