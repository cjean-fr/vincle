// Accessibility and structure checks on the generated site (dist/**/*.html),
// the layer the JSX lint cannot see: Markdown wrapping, landmarks, nesting.
// Run via `bun run check:html` (depends on the SSG generate task).
export default {
  extends: ["html-validate:recommended", "html-validate:a11y"],
  rules: {
    // Shiki emits inline styles for syntax highlighting; that is the
    // highlighter's output format, not a styling choice to police here.
    "no-inline-style": "off",
    // Generated markup and code samples carry trailing spaces; whitespace
    // style is the formatter's job on sources, not this check's.
    "no-trailing-whitespace": "off",
    // The search combobox's listbox is completed at runtime (search.ts
    // appends li[role="option"] rows); a native <select> or <datalist>
    // cannot render them. Same exception as the jsx-a11y disable in
    // SearchDialog.tsx.
    "prefer-native-element": ["error", { exclude: ["listbox"] }],
    // Tailwind preflight removes list markers, and Safari/VoiceOver then
    // drops list semantics; role="list" on the benchmark charts restores
    // them deliberately.
    "no-redundant-role": ["error", { exclude: ["list"] }],
  },
};
