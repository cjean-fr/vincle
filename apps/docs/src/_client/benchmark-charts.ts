const figures = document.querySelectorAll(".docs-bench-card");
const motion = matchMedia("(prefers-reduced-motion: reduce)");

if (figures.length && !motion.matches && "IntersectionObserver" in window) {
  const pending = new Set<Element>();
  const threshold = 0.4;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const { intersectionRatio, target } of entries) {
        if (intersectionRatio < threshold || !pending.delete(target)) continue;
        observer.unobserve(target);
        if (!motion.matches) target.classList.add("docs-bench-entered");
        target.classList.remove("docs-bench-pending");
      }
    },
    { threshold },
  );

  for (const figure of figures) {
    const { top, bottom } = figure.getBoundingClientRect();
    // Avoid hiding a figure the reader can already see, e.g. after restoring scroll.
    if (top < window.innerHeight && bottom > 0) continue;
    figure.classList.add("docs-bench-pending");
    pending.add(figure);
    observer.observe(figure);
  }

  if (pending.size) {
    motion.addEventListener("change", (event) => {
      if (!event.matches) return;
      observer.disconnect();
      for (const figure of pending) figure.classList.remove("docs-bench-pending");
      pending.clear();
    });
  }
}
