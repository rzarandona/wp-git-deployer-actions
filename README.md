# WP Git Deployer actions

GitHub Actions runtime for building and deploying WordPress components and website releases with WP Git Deployer.

- `gate` asks the site whether the run should build and deploy.
- `build` runs each plugin's and theme's own build (npm, Yarn, pnpm or Composer, from its lock file) before packaging. It holds no site credential and never contacts the site.
- `package` builds and validates a component or website release.
- `deploy` submits an authenticated deployment and follows its result.
- `edge-check` checks upstream body rejection on the deployment endpoint.

Pin each action to a reviewed commit. For example, a website workflow can start with:

```yaml
permissions:
  contents: read
  id-token: write

jobs:
  review:
    runs-on: [self-hosted, wp-git-deployer-site]
    steps:
      - uses: rzarandona/wp-git-deployer-actions/gate@COMMIT_SHA
        id: gate
        with:
          mode: website
          site-url: ${{ vars.WP_GIT_DEPLOYER_SITE }}
          credential: ${{ vars.WP_GIT_DEPLOYER_CREDENTIAL }}
          dispatch-request-id: ${{ inputs.request_id }}
          dispatch-commit: ${{ inputs.commit_sha }}
```

Replace `COMMIT_SHA` with the reviewed action commit. Configure the site URL and its OIDC credential ID for the intended site. Website dispatches use the request ID and exact commit supplied by that site. The runner must be able to reach it.

Actions use Node.js 24. Packaging also requires Git and 64-bit PHP with the `zip`, `intl`, `mbstring`, and `zlib` extensions. Component mode uses a dedicated site credential supplied through a GitHub secret; website mode uses GitHub OIDC.

`build` (website workflow version 6) builds a plugin or theme when its `package.json` has a `build` script and exactly one lock file, or when its `composer.json` requires packages, `composer.lock` is committed and `vendor/autoload.php` is not. It then replaces the component's committed built files. To keep deploying a component exactly as committed, add `{"build": false}` to its `.wp-git-deployer.json`. Optional repository secrets `COMPOSER_AUTH` and `NPM_TOKEN` reach only the build step; use read-only tokens.

Refer to each action's `action.yml` for its inputs and outputs. This repository contains the runtime only.
