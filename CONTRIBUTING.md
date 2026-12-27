# Contributing

Install Docker Engine, Docker Compose v2 or later, and Make. Run the commands from the repository root. The containers supply Node.js and pnpm.

## Develop and test

| Command | What it does |
| --- | --- |
| `make install` | Installs workspace dependencies. Generates the local app encryption key and Saleor signing key in `.env` if they are missing. |
| `make dev` | Starts the local Saleor stack and the app. |
| `make lint` | Runs the linter. |
| `make typecheck` | Checks the TypeScript types. |
| `make test` | Starts DynamoDB Local and runs the unit and integration tests. |

After `make dev`, create a Saleor staff user. Enter the email address and password when the command asks for them.

```sh
docker compose --profile dev exec saleor-api python manage.py createsuperuser
```

Open Saleor Dashboard at `http://localhost:9000/` and sign in. Open **Extensions**. Select **Add Extension**. Select **Install from manifest**. Enter `http://app.saleor.test:3000/api/manifest`. Saleor can resolve `app.saleor.test` on the Compose network. From your host, use `http://localhost:3000/api/manifest` to read the manifest, and `http://localhost:8000/graphql/` to call the Saleor API.

The configuration page needs HTTPS to receive an App Bridge token. Use `make e2e` to test the page through the HTTPS tunnel. Use `docker compose --profile dev down` to stop the development stack.

Run `pnpm --filter @monei/saleor-service generate` to regenerate `service/src/saleor/generated.ts` after a GraphQL query changes. The command downloads the pinned Saleor schema from GitHub.

The unit and integration tests use mock MONEI responses. The end-to-end tests use the MONEI test API.

## Run the end-to-end tests

1. Copy `e2e/.env.example` to `e2e/.env`.
2. Set `MONEI_TEST_API_KEY` in `e2e/.env`. Use a MONEI test API key.
3. Set `PAYPAL_SANDBOX_EMAIL` and `PAYPAL_SANDBOX_PASSWORD` in the same file. Use the PayPal sandbox buyer login from https://docs.monei.com/testing/.
4. To select a test account for the end-to-end helpers, set `MONEI_TEST_ACCOUNT_ID` in the same file. The seeded app configuration uses the account that MONEI returns for the test API key.
5. Enable card, Bizum, PayPal, Apple Pay, and Google Pay for that account.
6. Run `make e2e`.
7. Run `make e2e-stop` when you finish.

Keep `.env` and `e2e/.env` out of commits, logs, and reports. The Makefile passes `e2e/.env` to Docker Compose as an environment file.

`make e2e` resets the test stack and runs Playwright. The start script opens HTTPS tunnels for the app and storefront. It also creates test data and installs the app in Saleor. `make e2e-stop` removes the test containers, volumes, and generated files.

To keep the test stack running between test runs, use `make e2e-start` once. Run `make e2e-run` for each test run. Use `make e2e-stop` to clean up.

The default Saleor version is 3.23. To test a different API version, set `SALEOR_VERSION`. To set the dashboard image tag separately, use `SALEOR_DASHBOARD_VERSION`.

GitHub Actions uses the repository secrets `MONEI_TEST_API_KEY`, `PAYPAL_SANDBOX_EMAIL` and `PAYPAL_SANDBOX_PASSWORD`. It runs the end-to-end suite only on pull requests from this repository that release: to `prod`, or from a branch with a name that starts with `release`, for example `release-1.0.2`. To run it on another branch, start the **E2E** workflow by hand. Each run tests Saleor 3.23 and the latest stable Saleor 3.x release.

## Test a deployed stage

1. Set `MONEI_TEST_API_KEY` in `e2e/.env`. Use a MONEI test account that has card payments enabled.
2. Run `make smoke-remote E2E_APP_URL=https://app.example.com`. Replace the example with the HTTPS origin of the deployed app.
3. Use the transaction ID from the test output to find `callback_event_reported` with `signature` set to `verified` in the stage's callback Lambda logs. Check all app Lambda logs for errors during the test.
4. Run `make e2e-stop` to remove the test stack and close the tunnels.

The test opens HTTPS tunnels for Saleor and the storefront. It installs the deployed app, saves a test configuration and channel mapping in Saleor Dashboard, and completes a hosted card payment.

## Release

Run `npm publish` from `packages/storefront` to publish the first version by hand. The package must exist on npm before you can add a trusted publisher in its settings.

On npmjs.com, open the settings for `@monei-js/saleor`. Add a GitHub Actions trusted publisher. Set the organization to `MONEI`, the repository to `saleor-monei`, and the workflow filename to `publish.yml`. Allow direct `npm publish`.

1. On a `release-<version>` branch, increase the versions in `package.json`, `service/package.json`, and `packages/storefront/package.json`. Merge its pull request when the end-to-end suite is green.
2. Publish a GitHub release with the tag `v<version>`.
3. GitHub Actions publishes `@monei-js/saleor` to npm. Pre-release versions use the npm tag `next`.
