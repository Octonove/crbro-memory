// ─── CRBRO Brain Manager ─────────────────────────────────────────
// Core brain initialization, boot sequence, and path management

import path from 'node:path';
import { promises as fs } from 'node:fs';
import { readJSON, writeJSON, fileExists, listJSONFiles, now } from '../utils/fs.js';
import { sweepStaleLocks } from '../utils/lock.js';
import type { Manifest, BootResult, ActiveContext, HotTopics, Neuron, ProtocolDirective } from '../types/index.js';

/** The earlier of two ISO stamps (absent or unparseable loses). */
function earliestStamp(a: string | undefined, b: string | undefined): string | undefined {
  const ta = a ? Date.parse(a) : NaN, tb = b ? Date.parse(b) : NaN;
  if (!Number.isFinite(ta)) return Number.isFinite(tb) ? b : undefined;
  if (!Number.isFinite(tb)) return a;
  return tb < ta ? b : a;
}

/**
 * Where the brain lives. `CRBRO_PATH` is honoured when it is a usable
 * absolute path; anything else falls back to `~/.crbro`, and says so.
 *
 * The defence exists because of a real install. A launcher that did not know
 * the MCPB format handed the server the literal placeholder
 * `${user_config.brain_path}` as its path. Being relative, Node resolved it
 * against the launcher's working directory — C:\WINDOWS\system32 — and the
 * first mkdir died with EPERM. Claude Desktop itself may pass the same
 * placeholder when the optional folder field is left blank, which is exactly
 * what a non-technical user does. So: a value that still contains a template
 * hole is never a path; a relative value is resolved against the home folder,
 * never against wherever the host happened to launch us from. Warnings go to
 * stderr — stdout is the MCP wire.
 */
export function resolveBrainDir(
  env: NodeJS.ProcessEnv = process.env,
  warn: (msg: string) => void = (msg) => process.stderr.write(`[crbro] ${msg}\n`),
): string {
  const home = env['HOME'] || env['USERPROFILE'] || '.';
  const fallback = path.join(home, '.crbro');
  const raw = (env['CRBRO_PATH'] || '').trim();
  if (!raw) return fallback;

  if (/\$\{|%[A-Za-z_][A-Za-z0-9_]*%/.test(raw)) {
    warn(`CRBRO_PATH contiene un hueco sin sustituir (${raw}); uso ${fallback}`);
    return fallback;
  }
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.join(home, raw.slice(1));
  }
  if (!path.isAbsolute(raw)) {
    const resolved = path.join(home, raw);
    warn(`CRBRO_PATH es relativo (${raw}); lo resuelvo dentro de la carpeta personal: ${resolved}`);
    return resolved;
  }
  return raw;
}

// Resolved when a brain is built, never when this module is imported. It used
// to be a module constant, and a test that imported Brain before setting
// CRBRO_PATH got a server bound to the real ~/.crbro: five test entries and a
// fake neuron landed in a live brain (2.5 development). The environment at
// construction time is the only one that means anything.
const MANIFEST_FILE = 'manifest.json';
// The brain FORMAT, not the release. It moves only when the on-disk layout
// changes in a way that needs a migration, which is why it has stayed at 1.0.0
// while the package went to 1.8. The running version is reported separately by
// crbro_inspect view=status.
const CRBRO_VERSION = '1.0.0';

// ─── Paths ───────────────────────────────────────────────────────

function fileId(id: string): string {
  if (typeof id !== 'string' || !id || /[\\/:\0]/.test(id)) throw new Error(`Invalid id: ${JSON.stringify(String(id).slice(0, 80))}`);
  return id;
}

export class BrainPaths {
  readonly root: string;
  readonly cortex: string;
  readonly synapses: string;
  readonly hippocampus: string;
  readonly prefrontal: string;
  readonly archives: string;
  /** Copies kept before anything is removed. Nothing is deleted outright. */
  readonly quarantine: string;
  /** One directory per shared space. Each one is a git repository. */
  readonly shared: string;
  readonly search: string;
  readonly prompts: string;

  constructor(rootDir?: string) {
    this.root = rootDir || resolveBrainDir();
    this.cortex = path.join(this.root, 'cortex');
    this.synapses = path.join(this.root, 'synapses');
    this.hippocampus = path.join(this.root, 'hippocampus');
    this.prefrontal = path.join(this.root, 'prefrontal');
    this.archives = path.join(this.root, 'archives');
    this.quarantine = path.join(this.root, '.quarantine');
    this.shared = path.join(this.root, 'shared');
    this.search = path.join(this.root, '.search');
    this.prompts = path.join(this.root, 'prompts');
  }

  manifest(): string {
    return path.join(this.root, MANIFEST_FILE);
  }

  // An id is a file name, never a path: "../../x" from a tool argument (and,
  // with serve --http, from the network) must not read or write outside the brain.
  neuron(id: string): string {
    return path.join(this.cortex, `${fileId(id)}.json`);
  }

  synapse(id: string): string {
    return path.join(this.synapses, `${fileId(id)}.json`);
  }

  session(id: string): string {
    return path.join(this.hippocampus, `${id}.json`);
  }

  activeContext(): string {
    return path.join(this.prefrontal, 'active_context.json');
  }

  hotTopics(): string {
    return path.join(this.prefrontal, 'hot_topics.json');
  }

  globalMap(): string {
    return path.join(this.prefrontal, 'global_map.json');
  }

  /** Pre-v2 index. Kept only so the migration can delete it. */
  searchIndex(): string {
    return path.join(this.search, 'orama.index.json');
  }

  /** Chunk-level index (v2+). Separate filename so an old index is never loaded. */
  chunksIndex(): string {
    return path.join(this.search, 'chunks.index.json');
  }
}

// ─── Brain Manager ───────────────────────────────────────────────

export class Brain {
  private manifest: Manifest | null = null;
  readonly paths: BrainPaths;

  constructor(rootDir?: string) {
    this.paths = new BrainPaths(rootDir);
  }

  /**
   * Initialize the brain directory structure.
   *
   * Idempotent on purpose. This method is public API — scripts against the
   * dist call it before using the Cortex — and it used to overwrite the
   * manifest and the prefrontal files unconditionally, zeroing the counters
   * of a live brain with 1,186 neurons (nothing was lost, but boot reported
   * an empty brain until the manifest was rebuilt by hand). Now an existing
   * brain is left exactly as found; only what is missing gets created.
   */
  async initialize(): Promise<Manifest> {
    if (await fileExists(this.paths.manifest())) {
      const existente = await readJSON<Manifest>(this.paths.manifest());
      if (existente) {
        this.manifest = existente;
        return existente;
      }
      // Unreadable manifest: fall through and rebuild it, but never touch
      // prefrontal files that are still there.
    }

    // Create directories
    const dirs = [
      this.paths.cortex,
      this.paths.synapses,
      this.paths.hippocampus,
      this.paths.prefrontal,
      this.paths.archives,
      this.paths.quarantine,
      this.paths.shared,
      this.paths.search,
      this.paths.prompts,
    ];

    for (const dir of dirs) {
      await fs.mkdir(dir, { recursive: true });
    }

    // Create manifest
    const manifest: Manifest = {
      version: CRBRO_VERSION,
      created: now(),
      owner: 'user',
      brain_path: this.paths.root,
      total_neurons: 0,
      total_synapses: 0,
      total_sessions: 0,
      last_boot: null,
      last_consolidation: null,
      // A new brain has nothing older than this: the legacy grace never applies.
      staleness_since: now(),
    };

    await writeJSON(this.paths.manifest(), manifest);
    this.manifest = manifest;

    // Create empty prefrontal files
    const emptyContext: ActiveContext = {
      last_session: '',
      active_topics: [],
      pending_tasks: [],
      last_updated: now(),
    };
    if (!(await fileExists(this.paths.activeContext()))) {
      await writeJSON(this.paths.activeContext(), emptyContext);
    }

    const emptyHotTopics: HotTopics = {
      topics: [],
      last_recalculated: now(),
    };
    if (!(await fileExists(this.paths.hotTopics()))) {
      await writeJSON(this.paths.hotTopics(), emptyHotTopics);
    }

    return manifest;
  }

  /**
   * Clear the locks and guards a crash left, in every folder where CRBRO takes
   * one. The ages and owner checks are sweepStaleLocks'. Returns how many went.
   */
  async sweepLocks(): Promise<number> {
    const { root, cortex, synapses, hippocampus, prefrontal } = this.paths;
    const swept = await Promise.all([root, cortex, synapses, hippocampus, prefrontal].map(dir => sweepStaleLocks(dir)));
    return swept.reduce((sum, n) => sum + n, 0);
  }

  /**
   * Boot sequence — load manifest, verify integrity, return brain state.
   * If brain doesn't exist, initialize it first.
   */
  async boot(): Promise<BootResult> {
    const exists = await fileExists(this.paths.manifest());

    if (!exists) {
      // First boot — initialize
      const manifest = await this.initialize();
      return {
        status: 'initialized',
        total_neurons: 0,
        total_synapses: 0,
        total_sessions: 0,
        hot_topics: [],
        last_session: null,
        active_context: null,
        active_protocols: [],
        message: `CRBRO brain initialized at ${this.paths.root}. Ready for first session.`,
      };
    }

    // Before anything waits for a lock: a guard left by a crash is never
    // stolen, so every save that needed it timed out until maintenance ran.
    await this.sweepLocks();

    // Load manifest
    const enCache = this.manifest?.staleness_since;
    this.manifest = await readJSON<Manifest>(this.paths.manifest());
    if (!this.manifest) {
      throw new Error('CRBRO: Manifest exists but could not be read.');
    }
    // A stamp this process already knew survives a writer that dropped it
    // (an older CRBRO saving its counters): the earliest one stands.
    const sello = earliestStamp(this.manifest.staleness_since, enCache);
    if (sello) this.manifest.staleness_since = sello;

    // Load hot topics
    const hotTopics = await readJSON<HotTopics>(this.paths.hotTopics());

    // Load active context
    const activeContext = await readJSON<ActiveContext>(this.paths.activeContext());

    // Load active protocols
    const activeProtocols = await this.loadProtocols();

    // Pending items, split into what is open and what was just closed.
    const openItems = (activeContext?.pending_tasks || []).map(t =>
      typeof t === 'string'
        ? { id: '', text: t, added: '' }
        : t
    );
    const recentlyClosed = activeContext?.recently_closed || [];

    // Self-heal the counters. The manifest is derived data: the cortex on
    // disk is the truth, and a manifest that says 0 while a thousand neuron
    // files sit right there (a reset, a crash, an older bug) makes boot lie
    // about the whole brain. Three readdirs per boot buy an honest answer.
    const enDisco = {
      total_neurons: (await listJSONFiles(this.paths.cortex)).length,
      total_synapses: (await listJSONFiles(this.paths.synapses)).length,
      total_sessions: (await listJSONFiles(this.paths.hippocampus)).length,
    };
    if (this.manifest.total_neurons !== enDisco.total_neurons ||
        this.manifest.total_synapses !== enDisco.total_synapses ||
        this.manifest.total_sessions !== enDisco.total_sessions) {
      this.manifest.total_neurons = enDisco.total_neurons;
      this.manifest.total_synapses = enDisco.total_synapses;
      this.manifest.total_sessions = enDisco.total_sessions;
    }

    // Update boot timestamp
    this.manifest.last_boot = now();
    // The first boot of a CRBRO that knows shelf life stamps when it started
    // counting (docs/design/staleness.md, "legacy grace"): one field in a file
    // boot writes anyway; no neuron is touched.
    if (!this.manifest.staleness_since) this.manifest.staleness_since = this.manifest.last_boot;
    await writeJSON(this.paths.manifest(), this.manifest);

    return {
      status: 'ok',
      total_neurons: this.manifest.total_neurons,
      total_synapses: this.manifest.total_synapses,
      total_sessions: this.manifest.total_sessions,
      hot_topics: hotTopics?.topics || [],
      last_session: activeContext?.last_session || null,
      active_context: activeContext,
      active_protocols: activeProtocols,
      open_items: openItems,
      recently_closed: recentlyClosed,
      message:
        `CRBRO boot complete. ${this.manifest.total_neurons} neurons, ${this.manifest.total_synapses} synapses, ` +
        `${this.manifest.total_sessions} sessions. ${activeProtocols.length} active protocol(s). ` +
        `${openItems.length} open item(s), ${recentlyClosed.length} recently closed.`,
    };
  }

  /**
   * Get the current manifest.
   */
  async getManifest(): Promise<Manifest> {
    if (!this.manifest) {
      this.manifest = await readJSON<Manifest>(this.paths.manifest());
      if (!this.manifest) {
        throw new Error('CRBRO: Brain not initialized. Call boot() first.');
      }
    }
    return this.manifest;
  }

  /**
   * Update the manifest counters.
   */
  async updateManifest(updates: Partial<Manifest>): Promise<void> {
    const manifest = await this.getManifest();
    // The cache may predate the first boot of this version (another process
    // stamped the disk since), and writing it whole would erase the shelf-life
    // stamp, which the next boot would then set again, later: the legacy
    // grace would move. Keep the earliest stamp of disk and cache.
    const enDisco = await readJSON<Manifest>(this.paths.manifest()).catch(() => null);
    const sello = earliestStamp(enDisco?.staleness_since, manifest.staleness_since);
    if (sello) manifest.staleness_since = sello;
    Object.assign(manifest, updates);
    await writeJSON(this.paths.manifest(), manifest);
    this.manifest = manifest;
  }

  /**
   * Load all active protocol neurons and return as directives.
   * Protocols are neurons with type 'protocol' — their facts
   * become enforcement instructions injected at boot.
   */
  async loadProtocols(): Promise<ProtocolDirective[]> {
    const cortexDir = this.paths.cortex;
    const protocols: ProtocolDirective[] = [];

    try {
      const files = await fs.readdir(cortexDir);

      for (const file of files) {
        if (!file.startsWith('protocol_') || !file.endsWith('.json')) continue;

        // One unreadable protocol file costs that protocol only (2.11): it
        // used to end the loop, and every protocol after it left the boot.
        let neuron: Neuron | null = null;
        try { neuron = await readJSON<Neuron>(path.join(cortexDir, file)); } catch { continue; }
        if (!neuron) continue;
        const tags = Array.isArray(neuron.tags) ? neuron.tags : [];

        // Extract priority from tags (e.g., "priority:10")
        const priorityTag = tags.find(t => t.startsWith('priority:'));
        const priority = priorityTag ? parseInt(priorityTag.split(':')[1]) : 5;

        // Extract source from tags (e.g., "source:zero-deck")
        const sourceTag = tags.find(t => t.startsWith('source:'));
        const source = sourceTag ? sourceTag.split(':')[1] : 'manual';

        // Combine the ACTIVE facts into a single instruction block. Without
        // the filter, correcting a protocol via supersedes injected both the
        // old and the new wording into every session, side by side.
        const instructions = (neuron.facts || [])
          .filter(f => !f.status || f.status === 'active')
          .map(f => f.text)
          .join('\n\n');

        if (instructions.trim()) {
          protocols.push({
            id: neuron.id,
            name: neuron.name,
            priority,
            instructions,
            source,
          });
        }
      }
    } catch {
      // Cortex dir may not exist yet — return empty
    }

    // Sort by priority (highest first)
    protocols.sort((a, b) => b.priority - a.priority);
    return protocols;
  }
}
