// Load overrides before provider and telemetry modules read the environment.
// Keep exported service variables authoritative.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvFile } from 'node:process';

const file = join(import.meta.dirname, '../.env');
if (existsSync(file)) loadEnvFile(file);
