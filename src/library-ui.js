import { createResultItem } from "./search-ui.js";
import { element, actionButton } from "./video-card.js";

export function createLibraryUI({ store, onOpen, onPlay, onDownload, onQueue, onPlayAll, toast }) {
  const byId = (id) => document.getElementById(id);
  let activeList = "saved";
  let selectedVideo = null;
  const dialog = byId("save-dialog");
  const saveRows = new Map();
  const showError = (error) => {
    byId("save-dialog-error").textContent = error.message;
    byId("save-dialog-error").hidden = false;
  };
  const safely = (action) => { try { action(); } catch (error) { toast(error.message); } };
  const renderSaveLists = () => {
    const lists = store.snapshot().playlists;
    byId("save-dialog-lists").hidden = !selectedVideo;
    const rows = lists.map((list) => {
      let row = saveRows.get(list.id);
      if (!row) {
        const label = element("label", "save-option");
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        const caption = element("span", "");
        label.append(checkbox, caption);
        checkbox.addEventListener("change", () => {
          try {
            store.setMembership(list.id, selectedVideo, checkbox.checked);
            byId("save-dialog-error").hidden = true;
          } catch (error) { checkbox.checked = !checkbox.checked; showError(error); }
        });
        row = { label, checkbox, caption };
        saveRows.set(list.id, row);
      }
      row.checkbox.checked = selectedVideo ? store.contains(list.id, selectedVideo.videoId) : false;
      row.checkbox.setAttribute("aria-label", list.name);
      row.caption.textContent = `${list.name} (${list.items.length})`;
      return row.label;
    });
    const container = byId("save-dialog-lists");
    if (rows.some((row, index) => container.children[index] !== row) || rows.length !== container.children.length) container.replaceChildren(...rows);
  };
  const openSave = (item = null) => {
    selectedVideo = item;
    byId("save-dialog-title").textContent = item ? "재생목록에 저장" : "새 재생목록";
    byId("save-dialog-video").textContent = item?.title || "이름을 정해 영상들을 모아보세요.";
    byId("save-dialog-error").hidden = true;
    byId("playlist-name").value = "";
    renderSaveLists();
    dialog.showModal();
    if (!item) byId("playlist-name").focus();
  };
  const render = () => {
    const lists = store.snapshot().playlists;
    byId("playlist-nav").replaceChildren(...lists.filter((list) => list.id.startsWith("list-")).map((list) => {
      const button = actionButton(`☷ ${list.name}`, () => openList(list.id), "nav-item");
      button.dataset.listId = list.id;
      if (list.id === activeList && !byId("library-view").hidden) button.classList.add("active");
      return button;
    }));
    // All lists stay accessible on narrow screens, where the nav becomes a horizontal strip.
    const list = lists.find((entry) => entry.id === activeList) || lists[0];
    activeList = list.id;
    byId("library-title").textContent = list.name;
    byId("library-count").textContent = `동영상 ${list.items.length}개`;
    byId("play-list-button").disabled = list.items.length === 0;
    byId("library-empty").hidden = list.items.length > 0;
    byId("rename-playlist").hidden = !list.id.startsWith("list-");
    byId("delete-playlist").hidden = !list.id.startsWith("list-");
    byId("library-items").replaceChildren(...list.items.map((item, index) => {
      const card = createResultItem(item, {
        onPlay: () => onPlay(item, { items: list.items, name: list.name }),
        onDownload, onSave: openSave, onQueue,
      });
      const tools = element("div", "item-tools");
      const up = actionButton("↑ 위로", () => safely(() => store.move(list.id, item.videoId, -1)));
      const down = actionButton("↓ 아래로", () => safely(() => store.move(list.id, item.videoId, 1)));
      up.disabled = index === 0; down.disabled = index === list.items.length - 1;
      tools.append(up, down, actionButton("목록에서 삭제", () => safely(() => store.setMembership(list.id, item, false))));
      card.querySelector(".result-content").append(tools);
      return card;
    }));
    if (dialog.open) renderSaveLists();
  };
  const openList = (id) => {
    activeList = id;
    onOpen(id);
    render();
  };
  byId("nav-saved").addEventListener("click", () => openList("saved"));
  byId("nav-later").addEventListener("click", () => openList("later"));
  byId("new-playlist-button").addEventListener("click", () => openSave());
  byId("close-save-dialog").addEventListener("click", () => dialog.close());
  byId("create-playlist-form").addEventListener("submit", (event) => {
    event.preventDefault();
    try {
      const id = store.create(byId("playlist-name").value);
      if (selectedVideo) store.setMembership(id, selectedVideo, true);
      byId("playlist-name").value = "";
      byId("save-dialog-error").hidden = true;
      if (!selectedVideo) { dialog.close(); openList(id); }
      toast(selectedVideo ? "새 재생목록에 저장했습니다." : "재생목록을 만들었습니다.");
    } catch (error) { showError(error); }
  });
  byId("play-list-button").addEventListener("click", () => {
    const list = store.snapshot().playlists.find((entry) => entry.id === activeList);
    if (list?.items.length) onPlayAll(list);
  });
  byId("export-library").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([store.export()], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = "zaplay-video-library.json";
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  });
  byId("import-library").addEventListener("click", () => { byId("import-library-file").value = ""; byId("import-library-file").click(); });
  byId("import-library-file").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error("10MB 이하의 목록 파일을 선택해 주세요.");
      store.import(await file.text());
      toast("목록을 가져왔습니다. 기존 목록도 유지됩니다.");
    } catch (error) { toast(error.message); }
  });
  byId("rename-playlist").addEventListener("click", () => {
    byId("rename-input").value = store.snapshot().playlists.find((list) => list.id === activeList).name;
    byId("rename-dialog").showModal();
  });
  byId("cancel-rename").addEventListener("click", () => byId("rename-dialog").close());
  byId("rename-form").addEventListener("submit", (event) => {
    event.preventDefault();
    safely(() => { store.rename(activeList, byId("rename-input").value); byId("rename-dialog").close(); });
  });
  byId("delete-playlist").addEventListener("click", () => {
    if (!window.confirm("이 재생목록을 삭제할까요? 다른 목록에 저장한 영상은 유지됩니다.")) return;
    safely(() => { store.removeList(activeList); openList("saved"); });
  });
  store.subscribe(render);
  render();
  return { openSave, openList };
}
