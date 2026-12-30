"use client";

import {
  Database,
  File as FileOutline,
  FileCode,
  FileLetterP,
  FileLetterW,
  FileLetterX,
  FileText,
  FileZipper,
  Filmstrip,
  Font,
  MusicNote,
  Picture,
  Video,
} from "@gravity-ui/icons";

// Use the glyph to distinguish file types, leaving color for status.
const FILE_GLYPHS: {exts: string[]; Icon: typeof FileOutline}[] = [
  {exts: ["xlsx", "xls", "csv", "tsv", "ods", "numbers"], Icon: FileLetterX},
  {exts: ["doc", "docx", "dot", "rtf", "odt", "pages"], Icon: FileLetterW},
  {exts: ["ppt", "pptx", "pps", "pot", "potx", "key", "odp"], Icon: Filmstrip},
  {exts: ["pdf"], Icon: FileLetterP},
  {exts: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "heic", "avif", "tif", "tiff"], Icon: Picture},
  {exts: ["mp4", "mov", "avi", "mkv", "webm", "flv", "wmv", "m4v", "mpg", "mpeg"], Icon: Video},
  {exts: ["mp3", "wav", "flac", "ogg", "m4a", "aac", "wma", "opus", "mid", "midi"], Icon: MusicNote},
  {exts: ["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "zst", "iso", "dmg"], Icon: FileZipper},
  {exts: ["db", "sqlite", "sqlite3", "sql", "mdb", "accdb"], Icon: Database},
  {exts: ["py", "js", "jsx", "ts", "tsx", "mjs", "cjs", "json", "yaml", "yml", "toml", "ini", "cfg", "env", "sh", "bash", "css", "scss", "less", "html", "htm", "xml", "c", "cc", "cpp", "h", "hpp", "cs", "go", "rs", "java", "php", "rb", "swift", "kt", "lua", "r"], Icon: FileCode},
  {exts: ["ttf", "otf", "woff", "woff2", "eot"], Icon: Font},
  {exts: ["txt", "md", "markdown", "log", "rst"], Icon: FileText},
];

export function FileIcon({name}: {name: string}) {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const glyph = FILE_GLYPHS.find((g) => g.exts.includes(ext));
  const Icon = glyph?.Icon ?? FileOutline;
  return <Icon className="text-muted size-4" />;
}
