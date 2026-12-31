import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Author } from '../shared/types.ts';
import { Locks, newId, newToken, readJson, writeJson } from './util.ts';

const Settings = z.object({
  sessionToken: z.string().min(32).catch(newToken),
  mcpToken: z.string().min(32).catch(newToken),
  pageKey: z.string().min(32).catch(newToken),
  me: z.object({ id: z.string().min(1), name: z.string().min(1), kind: z.literal('person') })
    .catch(() => ({ id: newId('u'), name: 'Reviewer', kind: 'person' as const })),
  /** False only until the first start has had its chance to copy the sample project in. */
  started: z.boolean().catch(false),
});
export type Settings = z.infer<typeof Settings>;

/** The app's secrets and the person's name, in dataDir/config.json, readable by its owner only. */
export class Config {
  #locks = new Locks();

  private constructor(readonly path: string, public settings: Settings) {}

  static async open(dataDir: string): Promise<Config> {
    await mkdir(dataDir, { recursive: true });
    const path = join(dataDir, 'config.json');
    const saved = await readJson(path).catch(() => {
      console.error('config.json is damaged. New tokens were made; connect Claude again.');
      return null;
    });
    const config = new Config(path, Settings.parse(saved ?? {}));
    await config.save({});
    await chmod(path, 0o600);
    return config;
  }

  save(changes: Partial<Settings>): Promise<void> {
    return this.#locks.run('', async () => {
      const next = { ...this.settings, ...changes };
      await writeJson(this.path, next, 0o600);
      this.settings = next;
    });
  }

  async rename(name: string): Promise<Author> {
    await this.save({ me: { ...this.settings.me, name } });
    return this.settings.me;
  }
}
