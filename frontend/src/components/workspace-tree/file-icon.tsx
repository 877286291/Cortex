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

/**
 * File icon by type, colored like OS file managers (Excel = green,
 * Word = blue, PDF = red, …). Unknown types fall back to the muted
 * generic file outline.
 */
const FILE_GLYPHS: {exts: string[]; Icon: typeof FileOutline; cls: string}[] = [
  {exts: ["xlsx", "xls", "csv", "tsv", "ods", "numbers"], Icon: FileLetterX, cls: "text-emerald-500"},
  {exts: ["doc", "docx", "dot", "rtf", "odt", "pages"], Icon: FileLetterW, cls: "text-blue-500"},
  {exts: ["ppt", "pptx", "pps", "pot", "potx", "key", "odp"], Icon: Filmstrip, cls: "text-orange-500"},
  {exts: ["pdf"], Icon: FileLetterP, cls: "text-red-500"},
  {exts: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "heic", "avif", "tif", "tiff"], Icon: Picture, cls: "text-violet-500"},
  {exts: ["mp4", "mov", "avi", "mkv", "webm", "flv", "wmv", "m4v", "mpg", "mpeg"], Icon: Video, cls: "text-rose-500"},
  {exts: ["mp3", "wav", "flac", "ogg", "m4a", "aac", "wma", "opus", "mid", "midi"], Icon: MusicNote, cls: "text-fuchsia-500"},
  {exts: ["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "zst", "iso", "dmg"], Icon: FileZipper, cls: "text-amber-500"},
  {exts: ["db", "sqlite", "sqlite3", "sql", "mdb", "accdb"], Icon: Database, cls: "text-indigo-400"},
  {exts: ["py", "js", "jsx", "ts", "tsx", "mjs", "cjs", "json", "yaml", "yml", "toml", "ini", "cfg", "env", "sh", "bash", "css", "scss", "less", "html", "htm", "xml", "c", "cc", "cpp", "h", "hpp", "cs", "go", "rs", "java", "php", "rb", "swift", "kt", "lua", "r"], Icon: FileCode, cls: "text-cyan-500"},
  {exts: ["ttf", "otf", "woff", "woff2", "eot"], Icon: Font, cls: "text-teal-500"},
  {exts: ["txt", "md", "markdown", "log", "rst"], Icon: FileText, cls: "text-slate-400"},
];

export function FileIcon({name}: {name: string}) {
  const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
  const glyph = FILE_GLYPHS.find((g) => g.exts.includes(ext));
  const Icon = glyph?.Icon ?? FileOutline;
  return <Icon className={`${glyph?.cls ?? "text-muted"} size-4`} />;
}
