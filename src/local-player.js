/** 로컬 파일 입력만 담당하고 실제 화면 제어는 공통 player에 맡긴다. */
export function createLocalPlayer({ fileInput, player }) {
  const handleSelection = () => {
    const file = fileInput.files?.[0];
    if (file) player.openLocal(file);
  };
  fileInput.addEventListener("change", handleSelection);

  return {
    chooseFile: () => {
      fileInput.value = "";
      fileInput.click();
    },
    destroy: () => fileInput.removeEventListener("change", handleSelection),
  };
}
