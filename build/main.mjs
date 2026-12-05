import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BuildRefusal } from '../src/build-detect.mjs';
import { planBuild } from '../src/build-plan.mjs';
import { BuildFailed, buildSummary, runBuild } from '../src/build-run.mjs';
import { core } from '../src/core.mjs';

// The website workflow's build step (build step design §5): runs in the build job, which never holds a key or contacts the site.
const log = text => process.stdout.write(`${text}\n`);
try {
  const step = core.getInput('step');
  if (step !== 'plan' && step !== 'run') throw new Error('step must be plan or run');
  const plan = planBuild({ path: core.getInput('path') || '.', rootPath: core.getInput('root-path', { required: true }), scope: core.getInput('scope', { required: true }),
    excludedComponents: core.getInput('excluded-components') || '[]', sitePhp: core.getInput('site-php') });
  if (step === 'plan') {
    for (const notice of plan.notices) core.annotation('warning', 'Deployed as committed', notice);
    const outputs = { builds: plan.builds, needs_node: plan.needsNode, node_version: plan.nodeVersion, needs_php: plan.needsPhp, php_version: plan.phpVersion, cache_key: plan.cacheKey };
    for (const [name, value] of Object.entries(outputs)) core.setOutput(name, String(value));
    log(plan.builds ? `Build plan: ${plan.components.map(c => `${c.type} ${c.slug} (${c.tools.join(', ')})`).join('; ')}` : 'Nothing to build: every plugin and theme deploys as committed.');
  } else if (!plan.builds) {
    log('Nothing to build.');
  } else {
    const result = await runBuild(plan, { log, directory: join(process.env.RUNNER_TEMP ?? tmpdir(), 'wp-git-deployer-build') });
    core.summary(buildSummary(plan));
    core.setOutput('record', result.record);
  }
} catch (error) {
  if (error instanceof BuildRefusal) core.annotation('error', error.component ? `Build stopped: ${error.component.type} ${error.component.slug}` : 'Build stopped', error.message);
  else if (error instanceof BuildFailed) core.annotation('error', error.title, error.message);
  else core.annotation('error', 'Build stopped', String(error?.message ?? error).replace(/[\x00-\x1f\x7f]/g, ' '));
  process.exitCode = 1;
}
