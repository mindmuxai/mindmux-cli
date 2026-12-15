// Setup and upgrade install discovery in host directories outside MINDMUX_HOME.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const home = realpathSync(mkdtempSync(join(tmpdir(), 'mmx-hosts-')));
Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), MINDMUX_HOME: join(home, 'cli') });
process.once('exit', () => rmSync(home, { recursive: true, force: true }));
