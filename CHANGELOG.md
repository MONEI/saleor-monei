# Changelog

## 1.0.1

### Fixed

- Add the MIT license to the `@monei-js/saleor` package metadata.

## 1.0.0

### Breaking changes

This release replaces the 0.1.0 app. Install the new app from its manifest URL. Configure MONEI in Saleor Dashboard and map the Saleor channels. Version 0.1.0 never processed a payment. There are no payments or settings to migrate.

### Added

- Connect with MONEI or use a manual API key. Select test or live mode for each configuration.
- Take hosted or onsite payments with cards, Bizum, PayPal, Apple Pay, and Google Pay. Take hosted payments with MB WAY and Multibanco.
- Capture all or part of an authorization. Cancel the full authorization.
- Request full or partial refunds from Saleor. Record refunds that staff made in MONEI Dashboard.
- Let signed-in buyers save, reuse, and delete cards.
- Use `@monei-js/saleor` to add MONEI payments to your storefront.
- Self-host the app on AWS. Develop and run the test suites in Docker.
