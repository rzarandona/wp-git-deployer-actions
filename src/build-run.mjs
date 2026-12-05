import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * The build job's run step (build step design §5.5): each planned component's commands, in its directory, with bash.
 * Commands get CI=true, COREPACK_ENABLE_DOWNLOAD_PROMPT=0 and the optional COMPOSER_AUTH / NPM_TOKEN repository secrets.
 * A failure stops the job before packaging, so the deploy job never runs and the site is untouched.
 *
 * The commands are the repository's own code and its dependencies', running as the same user in the same job as this
 * action and the package step after it: nothing here contains them. What keeps a site safe is that the build job holds
 * no site key, credential or id-token and never contacts the site, and that the site checks every release itself.
 */
export const COREPACK = 'corepack@0.36.0';
const TAIL = 30;
/** The longest line the failure annotation repeats, and the most unterminated output kept while waiting for a line end. */
const LINE = 500;
const PARTIAL = 64 * 1024;
const TOOL_NAMES = { npm: 'npm', yarn: 'Yarn', pnpm: 'pnpm', composer: 'Composer', custom: 'its own commands' };
const PHP_VERSION_COMMAND = 'php -r \'echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION;\'';

export class BuildFailed extends Error {
  constructor(title, message) { super(message); this.name = 'BuildFailed'; this.title = title; }
}

/** The one folder the workflow's cache step saves and restores (`~/.cache/wp-git-deployer-build`). */
export function cacheDirectory(env) {
  return join(env.HOME ?? homedir(), '.cache', 'wp-git-deployer-build');
}

/**
 * The environment build commands see: the runner's, without the action's inputs or the runner's internal tokens (so no
 * build tool is handed them by accident; this is not a boundary, see above), with every package manager's download
 * cache under one folder, so one cache path covers npm, Yarn (classic and Berry), pnpm and Composer.
 */
export function commandEnv(env, cache = cacheDirectory(env)) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('INPUT_') || key.startsWith('ACTIONS_') || key === 'GITHUB_TOKEN') continue;
    if ((key === 'COMPOSER_AUTH' || key === 'NPM_TOKEN') && value === '') continue;
    out[key] = value;
  }
  return { ...out, CI: 'true', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', npm_config_cache: join(cache, 'npm'), YARN_CACHE_FOLDER: join(cache, 'yarn'),
    YARN_GLOBAL_FOLDER: join(cache, 'yarn-berry'), COMPOSER_CACHE_DIR: join(cache, 'composer') };
}

/** pnpm's store setting, given only to pnpm components: npm reads every npm_config_* variable and warns about this one. */
function toolEnv(component, cache) {
  return component.tools.includes('pnpm') ? { npm_config_store_dir: join(cache, 'pnpm') } : {};
}

/**
 * The string values inside COMPOSER_AUTH's JSON, line by line, except usernames: GitHub masks the secret only as a whole,
 * so a tool printing one token from it would show that token in the log and in the failure annotation.
 */
export function composerAuthSecrets(value) {
  let doc;
  try { doc = JSON.parse(value ?? ''); } catch { return []; }
  const out = [];
  const walk = (node, key) => {
    if (typeof node === 'string') { if (key !== 'username') out.push(...node.split(/\r?\n/).filter(line => line.trim() !== '')); return; }
    if (node !== null && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, k);
  };
  walk(doc, null);
  return [...new Set(out)];
}

/**
 * Runs one command with bash in `cwd`, streaming its output; resolves to its exit code and its last 30 lines, each cut
 * to 500 characters. Output that ends without a line end gets one, so the next workflow command starts its own line.
 */
export function bash(command, { cwd, env, write = chunk => process.stdout.write(chunk) }) {
  return new Promise(resolvePromise => {
    const lines = [];
    let partial = '';
    let done = false;
    let open = false;
    const keep = line => { lines.push(line.length > LINE ? line.slice(0, LINE) + '…' : line); if (lines.length > TAIL) lines.shift(); };
    const finish = result => { if (!done) { done = true; resolvePromise(result); } };
    const child = spawn('bash', ['-eo', 'pipefail', '-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = chunk => {
      write(chunk);
      open = chunk.length > 0 ? chunk[chunk.length - 1] !== 0x0a : open;
      const parts = (partial + chunk.toString('utf8')).split(/\r?\n/);
      partial = parts.pop();
      parts.forEach(keep);
      if (partial.length > PARTIAL) { keep(partial); partial = ''; }
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', error => finish({ code: 127, tail: [String(error?.message ?? error)] }));
    child.on('close', (code, signal) => {
      if (partial !== '') keep(partial);
      if (open) write('\n');
      finish({ code: code ?? (signal ? 128 : 1), tail: lines });
    });
  });
}

export async function runBuild(plan, { env = process.env, run = bash, log = () => {}, directory }) {
  const cache = cacheDirectory(env);
  const environment = commandEnv(env, cache);
  const cwd = process.cwd();
  const exec = (command, at, extra = {}) => run(command, { cwd: at, env: { ...environment, ...extra } });
  for (const secret of composerAuthSecrets(environment.COMPOSER_AUTH)) log(`::add-mask::${secret}`);
  if (plan.needsNode) {
    const { code, tail } = await exec('node --version', cwd);
    const have = tail.at(-1) ?? '';
    if (code !== 0 || /^v?([0-9]+)/.exec(have)?.[1] !== plan.nodeVersion.split('.')[0]) {
      throw new BuildFailed('Build stopped', `Node ${plan.nodeVersion} was asked for, but the runner has ${have || 'no Node'}.`);
    }
  }
  if (plan.needsPhp) {
    const { code, tail } = await exec(PHP_VERSION_COMMAND, cwd);
    const have = tail.at(-1) ?? '';
    if (code !== 0 || have !== plan.phpVersion) throw new BuildFailed('Build stopped', `PHP ${plan.phpVersion} was asked for, but the runner has ${have || 'no PHP'}.`);
  }
  if (plan.components.some(c => c.tools.includes('yarn') || c.tools.includes('pnpm'))) {
    // Node 25 and later no longer ship Corepack, so it is installed (pinned) when the runner's Node lacks it.
    const { code, tail } = await exec(`command -v corepack >/dev/null || npm install --global ${COREPACK}; corepack enable`, cwd);
    if (code !== 0) throw new BuildFailed('Build failed: Corepack', `Corepack could not be enabled for Yarn or pnpm (exit ${code}).\nLast lines:\n${tail.join('\n')}`);
  }
  for (const c of plan.components) {
    log(`::group::Build ${c.type} ${c.slug} (${c.tools.map(t => TOOL_NAMES[t]).join(', ')})`);
    try {
      for (const command of c.commands) {
        log(`$ ${command}`);
        const { code, tail } = await exec(command, c.directory, toolEnv(c, cache));
        if (code !== 0) {
          const php = c.tools.includes('composer') ? ` (PHP ${plan.phpVersion}, the version this site runs)` : '';
          throw new BuildFailed(`Build failed: ${c.type} ${c.slug}`, `${command} exited with ${code}${php}.\nLast lines:\n${tail.join('\n')}`);
        }
      }
    } finally { log('::endgroup::'); }
  }
  const record = { format: 'wp-git-deployer-build/1', node: plan.needsNode ? plan.nodeVersion : null, php: plan.needsPhp ? plan.phpVersion : null,
    components: plan.components.map(c => ({ type: c.type, slug: c.slug, tools: c.tools, commands: c.commands, locks: c.lockHashes })) };
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'build.json');
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n');
  return { record: path };
}

/** The job summary: each component with its tools and commands, the versions, and what deploys as committed. */
export function buildSummary(plan) {
  const cell = text => '`' + text.replaceAll('|', '\\|').replaceAll('`', "'") + '`';
  const versions = [plan.needsNode ? `Node ${plan.nodeVersion}` : '', plan.needsPhp ? `PHP ${plan.phpVersion}` : ''].filter(Boolean).join(', ');
  const rows = plan.components.map(c => `| ${c.type} ${c.slug} | ${c.tools.map(t => TOOL_NAMES[t]).join(', ')} | ${c.commands.map(cell).join('<br>')} |`);
  return `### WP Git Deployer build\n\nBuilt with ${versions}.\n\n| Plugin or theme | Tools | Commands |\n|---|---|---|\n${rows.join('\n')}\n`
    + (plan.notices.length > 0 ? `\nDeployed as committed:\n\n${plan.notices.map(n => `- ${n}`).join('\n')}\n` : '');
}
