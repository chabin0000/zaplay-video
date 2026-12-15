export function createNoticeController({ content, toggle }) {
  const setExpanded = (expanded) => {
    content.hidden = !expanded;
    toggle.textContent = expanded ? "간략히" : "더보기";
    toggle.setAttribute("aria-expanded", String(expanded));
  };
  const onToggle = () => setExpanded(content.hidden);
  setExpanded(false);
  toggle.addEventListener("click", onToggle);
  return { destroy: () => toggle.removeEventListener("click", onToggle) };
}
