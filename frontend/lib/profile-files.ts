// Checks on the chosen files before they are sent (the backend checks again).

export const MAX_FILE_BYTES = 64 * 1024;

export function profileFileError(file: Pick<File, "name" | "size">): string | null {
  if (!/\.(json|ya?ml)$/i.test(file.name)) return "Choose a .json, .yaml or .yml file.";
  return sizeError(file);
}

export function notesFileError(file: Pick<File, "name" | "size">): string | null {
  if (!/\.md$/i.test(file.name)) return "Notes must be a Markdown file (.md).";
  return sizeError(file);
}

function sizeError(file: Pick<File, "size">): string | null {
  if (file.size === 0) return "The file is empty.";
  if (file.size > MAX_FILE_BYTES) return `The file is ${Math.ceil(file.size / 1024)} KB; the limit is 64 KB.`;
  return null;
}
