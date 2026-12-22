# @vincle/eslint-plugin

## 0.11.0 — 2026-12-22

### Added

- New rule `@vincle/no-suspense-rid` (error in `recommended`): the kitajs `rid` prop on `<Suspense>` is accepted by `@vincle/flow` for source compatibility but ignored, because Flow isolates each render by context.

### Fixed

- The autofix of `@vincle/no-global-jsx-namespace` adds its import after the existing ones, or below a leading pragma, `/// <reference>`, directive or shebang. Written above them, it disabled `/** @jsxImportSource */` without an error, and broke a file that starts with a shebang.

## 0.10.0 — 2026-11-01

### Added

- New rule `@vincle/no-ambiguous-html-children` (error in `recommended`): a component receiving both `dangerouslySetInnerHTML` and children hides which source of content its contract uses. On HTML tags, the runtime already refuses the conflict at construction.

## 0.9.1 — 2026-10-05

- Refresh the packaged README with concise usage and Bun, pnpm, and npm installation commands.
