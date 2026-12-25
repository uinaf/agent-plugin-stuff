import fs from "node:fs";
import path from "node:path";

export interface TreeFile {
  file: string;
  content: Buffer;
  mode: number;
}

// SAFETY: a linked folder brings in files from outside, and a dangling link would pass for a missing folder.
export function hasFolder(dir: string, label: string): boolean {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });

  if (stat?.isSymbolicLink() === true) {
    throw new Error(`${label} is a symbolic link`);
  }

  if (stat?.isDirectory() === false) {
    throw new Error(`${label} is not a folder`);
  }

  return stat !== undefined;
}

export function readTree(dir: string, label: string): Array<TreeFile> {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .flatMap((e) => {
      const source = path.join(e.parentPath, e.name);

      // SAFETY: a link could reach the criteria, or bring in files from outside the folder that names the source.
      if (e.isSymbolicLink()) {
        throw new Error(`${label} contains a symbolic link: ${source}`);
      }

      return e.isFile()
        ? [
            {
              file: path.relative(dir, source),
              content: fs.readFileSync(source),
              mode: fs.statSync(source).mode & 0o777,
            },
          ]
        : [];
    })
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

export function writeTree(files: Array<TreeFile>, dir: string): void {
  for (const { file, content, mode } of files) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    fs.chmodSync(target, mode);
  }
}
