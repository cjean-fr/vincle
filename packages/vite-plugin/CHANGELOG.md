# @vincle/vite-plugin

## 0.9.2 — 2026-12-08

- Accept any `@vincle/core` from `0.9.1` up to, but not including, `1.0.0` as a peer. The peer was a list of caret ranges, which for a `0.x` package stops at the next minor and needed a new release of this package for every Core minor.

## 0.9.1 — 2026-11-01

- Accept `@vincle/core` `^0.10.0` as a peer alongside `^0.9.1`.

## 0.9.0 — 2026-10-05

- Initial npm publication of the Vincle Vite integration.
- Validate manifest chunks and report manifest read failures with actionable diagnostics.
