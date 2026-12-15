import { formatDuration } from "./search-ui.js";

export const element = (tag, className, text = "") => {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
};
export const actionButton = (label, action, className = "media-button") => {
  const button = element("button", className, label);
  button.type = "button";
  button.addEventListener("click", action);
  return button;
};

export function compactCard(item, { onPlay, onSave, onQueue, onRemove, removeLabel = "숨기기" }) {
  const card = element("article", "compact-card");
  card.dataset.videoId = item.videoId;
  const thumbnail = actionButton("", () => onPlay(item), "thumbnail-frame");
  thumbnail.setAttribute("aria-label", `${item.title} 재생`);
  if (item.thumbnail) {
    const image = document.createElement("img");
    image.src = item.thumbnail;
    image.alt = "";
    image.loading = "lazy";
    image.addEventListener("error", () => image.remove(), { once: true });
    thumbnail.append(image);
  }
  const duration = formatDuration(item.durationSeconds);
  if (duration) thumbnail.append(element("span", "duration-badge", duration));
  const content = element("div", "compact-content");
  content.append(actionButton(item.title, () => onPlay(item), "compact-title"), element("p", "compact-channel", item.channelTitle));
  if (item.reason) content.append(element("p", "compact-reason", item.reason));
  const actions = element("div", "compact-actions");
  if (onSave) actions.append(actionButton("저장", () => onSave(item)));
  if (onQueue) actions.append(actionButton("다음에 재생", () => onQueue(item)));
  if (onRemove) actions.append(actionButton(removeLabel, () => onRemove(item.videoId)));
  content.append(actions);
  card.append(thumbnail, content);
  return card;
}
