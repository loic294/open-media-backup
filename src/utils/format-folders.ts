/** Accept either separator in the editor; persist portable device-relative paths. */
export function parseFormatFolders(text: string): string[] {
  return [
    ...new Set(
      text
        .split(/\r?\n/)
        .map((line) => line.trim().replaceAll("\\", "/"))
        .filter(Boolean),
    ),
  ];
}

export function formatFolderError(folders: string[]): string | null {
  for (const folder of folders) {
    if (
      /[\\:<>"|?*]/.test(folder) ||
      [...folder].some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || (code >= 127 && code <= 159);
      }) ||
      folder
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            /[. ]$/.test(part) ||
            /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part),
        )
    ) {
      return `Invalid format folder "${folder}": use a relative folder path with portable folder names.`;
    }
  }
  return null;
}
